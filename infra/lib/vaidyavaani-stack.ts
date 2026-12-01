import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { Construct } from 'constructs';
import * as path from 'path';

export interface VaidyaVaaniStackProps extends cdk.StackProps {
  stage: string;
}

export class VaidyaVaaniStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: VaidyaVaaniStackProps) {
    super(scope, id, props);

    const { stage } = props;

    // ─── Shared Lambda runtime config ────────────────────────────────────────
    // All Lambdas use the compiled dist/ output from src/
    const srcDist = path.join(__dirname, '../../src/dist');
    const commonEnv: Record<string, string> = {
      NODE_ENV: 'production',
      // Everything in us-east-1 — Bedrock, Lambda, DynamoDB all in the same region.
      // No cross-region hops. Simpler IAM, lower latency for hackathon demo.
      BEDROCK_REGION: 'us-east-1',
    };

    // =========================================================================
    // DYNAMODB TABLES
    // =========================================================================

    // Conversation state — TTL 1 hour, auto-cleans abandoned calls
    const conversationStateTable = new dynamodb.Table(this, 'ConversationStateTable', {
      tableName: `vaidyavaani-conversation-state`,
      partitionKey: { name: 'callSid', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecovery: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // safe to destroy — TTL cleans data anyway
    });

    // Call records — TTL 90 days (DPDP Act compliance)
    const callsTable = new dynamodb.Table(this, 'CallsTable', {
      tableName: `vaidyavaani-calls`,
      partitionKey: { name: 'callId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecovery: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN, // retain call records — DPDP compliance
    });

    // Emergency scripts — PK: condition_id, SK: patient_category
    // Seeded by seedEmergencyScripts.mjs — never auto-deleted
    const emergencyScriptsTable = new dynamodb.Table(this, 'EmergencyScriptsTable', {
      tableName: `vaidyavaani-emergency-scripts`,
      partitionKey: { name: 'condition_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'patient_category', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // STD codes — landline prefix → city/district/state (~600 entries)
    // Seeded by seedStdCodes.mjs
    const stdCodesTable = new dynamodb.Table(this, 'StdCodesTable', {
      tableName: `vaidyavaani-std-codes`,
      partitionKey: { name: 'stdCode', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Mobile circles — prefix4 → telecom circle/state (~2000 entries)
    // Seeded by seedMobileCircles.mjs
    const mobileCirclesTable = new dynamodb.Table(this, 'MobileCirclesTable', {
      tableName: `vaidyavaani-mobile-circles`,
      partitionKey: { name: 'prefix4', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Emergency notifications — hospital dashboard polling, TTL 2 hours
    const emergencyNotificationsTable = new dynamodb.Table(this, 'EmergencyNotificationsTable', {
      tableName: `vaidyavaani-emergency-notifications`,
      partitionKey: { name: 'emergencyId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Emergency acceptances — hospital accepts patient, TTL 2 hours
    const emergencyAcceptancesTable = new dynamodb.Table(this, 'EmergencyAcceptancesTable', {
      tableName: `vaidyavaani-emergency-acceptances`,
      partitionKey: { name: 'acceptanceId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // =========================================================================
    // S3 + KMS — Call Recordings
    // =========================================================================

    const recordingsKey = new kms.Key(this, 'RecordingsKey', {
      alias: `alias/vaidyavaani-recordings-${stage}`,
      description: 'VaidyaVaani call recordings encryption key (DPDP Act)',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const recordingsBucket = new s3.Bucket(this, 'RecordingsBucket', {
      bucketName: `vaidyavaani-recordings-${this.account}-${stage}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: recordingsKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      lifecycleRules: [
        {
          id: 'GlacierThenDelete',
          transitions: [
            { storageClass: s3.StorageClass.GLACIER, transitionAfter: cdk.Duration.days(30) },
          ],
          expiration: cdk.Duration.days(90),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN, // never auto-delete recordings
    });

    // =========================================================================
    // SNS — Alerts Topic
    // =========================================================================

    const alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      topicName: `vaidyavaani-alerts-${stage}`,
      displayName: 'VaidyaVaani Alerts',
    });


    // =========================================================================
    // LAMBDA FUNCTIONS — Step Functions Targets
    // These have no API Gateway routes. SFN invokes them directly.
    // =========================================================================

    // --- Send SMS ---
    const sendSmsFn = new lambda.Function(this, 'SendSmsFunction', {
      functionName: `vaidyavaani-send-sms-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/sendSms.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    // Direct-to-phone SMS via SNS publish — no topic subscription needed
    sendSmsFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['sns:Publish'],
      resources: ['*'],
      conditions: { StringEquals: { 'sns:Protocol': 'sms' } },
    }));
    alertsTopic.grantPublish(sendSmsFn);

    // --- Emergency Dispatch ---
    // 65s timeout: Layer 1 has a 60s hospital acceptance window
    const emergencyDispatchFn = new lambda.Function(this, 'EmergencyDispatchFunction', {
      functionName: `vaidyavaani-emergency-dispatch-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/emergencyDispatch.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(65),
      memorySize: 512,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    emergencyNotificationsTable.grantReadWriteData(emergencyDispatchFn);
    emergencyAcceptancesTable.grantReadWriteData(emergencyDispatchFn);
    emergencyDispatchFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['sns:Publish'],
      resources: ['*'],
    }));

    // --- ASHA Alert ---
    const ashaAlertFn = new lambda.Function(this, 'ASHAAlertFunction', {
      functionName: `vaidyavaani-asha-alert-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/ashaAlert.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    ashaAlertFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['sns:Publish'],
      resources: ['*'],
    }));

    // --- Surveillance Log (lightweight per-call write) ---
    const surveillanceLogFn = new lambda.Function(this, 'SurveillanceLogFunction', {
      functionName: `vaidyavaani-surveillance-log-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/surveillanceLog.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    callsTable.grantReadWriteData(surveillanceLogFn);

    // --- Call Logger (final SFN step — always runs) ---
    const callLoggerFn = new lambda.Function(this, 'CallLoggerFunction', {
      functionName: `vaidyavaani-call-logger-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/callLogger.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv, RECORDINGS_BUCKET: recordingsBucket.bucketName },
      architecture: lambda.Architecture.ARM_64,
    });
    callsTable.grantReadWriteData(callLoggerFn);
    recordingsBucket.grantReadWrite(callLoggerFn);
    recordingsKey.grantEncryptDecrypt(callLoggerFn);

    // --- Referral (general triage branch only) ---
    const referralFn = new lambda.Function(this, 'ReferralFunction', {
      functionName: `vaidyavaani-referral-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/referral.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });

    // --- Follow-Up Trigger Lambda (EventBridge fires this on schedule) ---
    const followUpTriggerFn = new lambda.Function(this, 'FollowUpTriggerFunction', {
      functionName: `vaidyavaani-follow-up-trigger-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/followUpTrigger.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    conversationStateTable.grantReadWriteData(followUpTriggerFn);

    // Allow EventBridge rules with prefix vv-fu-* to invoke this Lambda
    followUpTriggerFn.addPermission('AllowEventBridgeFollowUp', {
      principal: new iam.ServicePrincipal('events.amazonaws.com'),
      sourceArn: `arn:aws:events:${this.region}:${this.account}:rule/vv-fu-*`,
    });

    // --- Follow-Up Scheduler (creates/deletes EventBridge rules) ---
    const followUpFn = new lambda.Function(this, 'FollowUpFunction', {
      functionName: `vaidyavaani-follow-up-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/followUp.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        ...commonEnv,
        FOLLOW_UP_LAMBDA_ARN: followUpTriggerFn.functionArn,
      },
      architecture: lambda.Architecture.ARM_64,
    });
    // FollowUpSchedulerService creates/deletes EventBridge rules dynamically
    followUpFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['events:PutRule', 'events:PutTargets', 'events:RemoveTargets', 'events:DeleteRule'],
      resources: [`arn:aws:events:${this.region}:${this.account}:rule/vv-fu-*`],
    }));
    // Must also be able to pass the trigger Lambda as a target
    followUpFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:AddPermission', 'lambda:RemovePermission'],
      resources: [followUpTriggerFn.functionArn],
    }));

    // --- Chronic Care ---
    const chronicCareFn = new lambda.Function(this, 'ChronicCareFunction', {
      functionName: `vaidyavaani-chronic-care-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/chronicCare.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    chronicCareFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['sns:Publish'],
      resources: ['*'],
    }));


    // =========================================================================
    // STEP FUNCTIONS — Post-Triage Orchestration
    // Consumes triageWorkflow.json directly. CDK substitutes Lambda ARNs
    // into the ${placeholder} variables at deploy time.
    // =========================================================================

    const triageWorkflow = new sfn.StateMachine(this, 'TriageWorkflow', {
      stateMachineName: `vaidyavaani-triage-workflow-${stage}`,
      definitionBody: sfn.DefinitionBody.fromFile(
        path.join(__dirname, '../../src/stepfunctions/triageWorkflow.json')
      ),
      definitionSubstitutions: {
        SendSmsLambdaArn:           sendSmsFn.functionArn,
        EmergencyDispatchLambdaArn: emergencyDispatchFn.functionArn,
        ASHAAlertLambdaArn:         ashaAlertFn.functionArn,
        SurveillanceLogLambdaArn:   surveillanceLogFn.functionArn,
        CallLoggerLambdaArn:        callLoggerFn.functionArn,
        ReferralLambdaArn:          referralFn.functionArn,
        FollowUpLambdaArn:          followUpFn.functionArn,
        ChronicCareLambdaArn:       chronicCareFn.functionArn,
      },
      timeout: cdk.Duration.minutes(10),
      tracingEnabled: true,
    });

    // Grant SFN permission to invoke all target Lambdas
    sendSmsFn.grantInvoke(triageWorkflow);
    emergencyDispatchFn.grantInvoke(triageWorkflow);
    ashaAlertFn.grantInvoke(triageWorkflow);
    surveillanceLogFn.grantInvoke(triageWorkflow);
    callLoggerFn.grantInvoke(triageWorkflow);
    referralFn.grantInvoke(triageWorkflow);
    followUpFn.grantInvoke(triageWorkflow);
    chronicCareFn.grantInvoke(triageWorkflow);

    // =========================================================================
    // LAMBDA FUNCTIONS — API-Facing
    // =========================================================================

    // --- Main IVR Call Handler ---
    const callHandlerFn = new lambda.Function(this, 'CallHandlerFunction', {
      functionName: `vaidyavaani-call-handler-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'handlers/callHandler.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(29), // API GW hard limit is 29s
      memorySize: 1024,
      environment: {
        ...commonEnv,
        STEP_FUNCTIONS_ARN: triageWorkflow.stateMachineArn,
        // Set these manually after creating Bedrock KB + Guardrail in console:
        BEDROCK_KB_ID: '',
        BEDROCK_GUARDRAIL_ID: '',
        BEDROCK_GUARDRAIL_VERSION: 'DRAFT',
      },
      architecture: lambda.Architecture.ARM_64,
    });

    // DynamoDB access
    conversationStateTable.grantReadWriteData(callHandlerFn);
    callsTable.grantReadWriteData(callHandlerFn);
    emergencyScriptsTable.grantReadData(callHandlerFn);
    stdCodesTable.grantReadData(callHandlerFn);
    mobileCirclesTable.grantReadData(callHandlerFn);

    // Step Functions — start execution after call ends
    triageWorkflow.grantStartExecution(callHandlerFn);

    // Bedrock — Nova Lite (extraction) + Nova Pro (triage) + Nova Micro (fallback)
    callHandlerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: [
        `arn:aws:bedrock:${this.region}::foundation-model/amazon.nova-lite-v1:0`,
        `arn:aws:bedrock:${this.region}::foundation-model/us.amazon.nova-pro-v1:0`,
        `arn:aws:bedrock:${this.region}::foundation-model/amazon.nova-micro-v1:0`,
      ],
    }));

    // Bedrock Knowledge Base retrieval (KB ID set manually after console creation)
    callHandlerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:Retrieve', 'bedrock:RetrieveAndGenerate'],
      resources: [`arn:aws:bedrock:${this.region}:${this.account}:knowledge-base/*`],
    }));

    // Bedrock Guardrail (ID set manually after console creation)
    callHandlerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:ApplyGuardrail'],
      resources: [`arn:aws:bedrock:${this.region}:${this.account}:guardrail/*`],
    }));

    // Polly for TTS (Twilio uses Polly.Aditi via TwiML — no direct SDK call needed,
    // but grant in case we add direct synthesis later)
    callHandlerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['polly:SynthesizeSpeech'],
      resources: ['*'],
    }));

    // --- Hospital Dashboard ---
    const hospitalDashboardFn = new lambda.Function(this, 'HospitalDashboardFunction', {
      functionName: `vaidyavaani-hospital-dashboard-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'handlers/hospitalDashboard.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(10),
      memorySize: 512,
      environment: { ...commonEnv },
      architecture: lambda.Architecture.ARM_64,
    });
    emergencyNotificationsTable.grantReadWriteData(hospitalDashboardFn);
    emergencyAcceptancesTable.grantReadWriteData(hospitalDashboardFn);

    // =========================================================================
    // SURVEILLANCE BATCH — EventBridge cron every 6 hours
    // =========================================================================

    const surveillanceBatchFn = new lambda.Function(this, 'SurveillanceBatchFunction', {
      functionName: `vaidyavaani-surveillance-batch-${stage}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'lambda/surveillanceBatch.handler',
      code: lambda.Code.fromAsset(srcDist),
      timeout: cdk.Duration.seconds(120),
      memorySize: 512,
      environment: {
        ...commonEnv,
        ALERTS_TOPIC_ARN: alertsTopic.topicArn,
      },
      architecture: lambda.Architecture.ARM_64,
    });
    callsTable.grantReadData(surveillanceBatchFn);
    alertsTopic.grantPublish(surveillanceBatchFn);

    new events.Rule(this, 'SurveillanceCron', {
      ruleName: `vaidyavaani-surveillance-cron-${stage}`,
      description: 'Disease surveillance batch — runs every 6 hours',
      schedule: events.Schedule.rate(cdk.Duration.hours(6)),
      targets: [new targets.LambdaFunction(surveillanceBatchFn)],
    });


    // =========================================================================
    // API GATEWAY
    // =========================================================================

    const api = new apigateway.RestApi(this, 'VaidyaVaaniApi', {
      restApiName: `vaidyavaani-api-${stage}`,
      description: 'VaidyaVaani IVR webhook API — Twilio + hospital dashboard',
      endpointTypes: [apigateway.EndpointType.REGIONAL],
      deployOptions: {
        stageName: stage,
        throttlingRateLimit: 100,   // 100 req/s — well above expected IVR load
        throttlingBurstLimit: 200,
        loggingLevel: apigateway.MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,    // never log request bodies (PII)
      },
      // Twilio sends application/x-www-form-urlencoded
      binaryMediaTypes: ['application/x-www-form-urlencoded'],
    });

    const callHandlerIntegration = new apigateway.LambdaIntegration(callHandlerFn, {
      proxy: true,
    });
    const hospitalIntegration = new apigateway.LambdaIntegration(hospitalDashboardFn, {
      proxy: true,
    });

    // Twilio webhook routes
    api.root.addResource('incoming').addMethod('POST', callHandlerIntegration);
    api.root.addResource('gather').addMethod('POST', callHandlerIntegration);
    api.root.addResource('status').addMethod('POST', callHandlerIntegration);
    api.root.addResource('missed-call').addMethod('POST', callHandlerIntegration);

    // Hospital dashboard routes
    const hospital = api.root.addResource('hospital');
    hospital.addResource('notify').addMethod('POST', hospitalIntegration);
    hospital.addResource('accept').addMethod('POST', hospitalIntegration);
    hospital.addResource('status').addMethod('GET', hospitalIntegration);

    // =========================================================================
    // OUTPUTS — printed after cdk deploy, used for Twilio config + seeding
    // =========================================================================

    new cdk.CfnOutput(this, 'ApiUrl', {
      value: api.url,
      description: 'API Gateway base URL',
    });

    new cdk.CfnOutput(this, 'IncomingCallUrl', {
      value: `${api.url}incoming`,
      description: 'Twilio Voice webhook URL — set this as the incoming call webhook',
    });

    new cdk.CfnOutput(this, 'GatherUrl', {
      value: `${api.url}gather`,
      description: 'Twilio Gather action URL',
    });

    new cdk.CfnOutput(this, 'StatusCallbackUrl', {
      value: `${api.url}status`,
      description: 'Twilio StatusCallback URL',
    });

    new cdk.CfnOutput(this, 'HospitalDashboardUrl', {
      value: `${api.url}hospital`,
      description: 'Hospital dashboard API base URL',
    });

    new cdk.CfnOutput(this, 'TriageWorkflowArn', {
      value: triageWorkflow.stateMachineArn,
      description: 'Step Functions state machine ARN',
    });

    new cdk.CfnOutput(this, 'RecordingsBucketName', {
      value: recordingsBucket.bucketName,
      description: 'S3 bucket for call recordings',
    });

    new cdk.CfnOutput(this, 'AlertsTopicArn', {
      value: alertsTopic.topicArn,
      description: 'SNS topic ARN for alerts',
    });

    new cdk.CfnOutput(this, 'CallHandlerFunctionArn', {
      value: callHandlerFn.functionArn,
      description: 'Call handler Lambda ARN — update env vars after Bedrock KB creation',
    });
  }
}
