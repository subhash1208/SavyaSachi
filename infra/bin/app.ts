#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { VaidyaVaaniStack } from '../lib/vaidyavaani-stack';

const app = new cdk.App();

const stage = app.node.tryGetContext('stage') ?? 'dev';

new VaidyaVaaniStack(app, `VaidyaVaaniStack-${stage}`, {
  stage,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: 'us-east-1',
  },
  description: `VaidyaVaani IVR Health Assistant — ${stage}`,
});
