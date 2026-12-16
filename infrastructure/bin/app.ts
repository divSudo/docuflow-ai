#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { StorageStack } from '../lib/stacks/storage-stack';
import { AppStack } from '../lib/stacks/app-stack';

const app   = new cdk.App();
const env   = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' };
const stage = app.node.tryGetContext('stage') ?? 'dev';

const storage = new StorageStack(app, 'DocuFlow-Storage-' + stage, { env, stage });

new AppStack(app, 'DocuFlow-App-' + stage, {
  env, stage,
  documentBucket: storage.documentBucket,
  resultsBucket:  storage.resultsBucket,
  jobTable:       storage.jobTable,
  dbSecret:       storage.dbSecret,
});

cdk.Tags.of(app).add('Project', 'DocuFlow-AI');
cdk.Tags.of(app).add('Stage', stage);
cdk.Tags.of(app).add('ManagedBy', 'CDK');
