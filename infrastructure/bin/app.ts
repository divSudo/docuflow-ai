#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { StorageStack } from '../lib/stacks/storage-stack';
import { MessagingStack } from '../lib/stacks/messaging-stack';
import { WorkflowStack } from '../lib/stacks/workflow-stack';
import { ApiStack } from '../lib/stacks/api-stack';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' };
const stage = app.node.tryGetContext('stage') ?? 'dev';

const storage  = new StorageStack(app,  `DocuFlow-Storage-${stage}`,  { env, stage });
const messaging = new MessagingStack(app, `DocuFlow-Messaging-${stage}`, { env, stage });
const workflow  = new WorkflowStack(app,  `DocuFlow-Workflow-${stage}`, { env, stage,
  documentBucket: storage.documentBucket, resultsBucket: storage.resultsBucket,
  jobTable: storage.jobTable, dbSecret: storage.dbSecret,
  notificationTopic: messaging.notificationTopic, dlq: messaging.dlq,
});
new ApiStack(app, `DocuFlow-Api-${stage}`, {
  env, stage, intakeLambda: workflow.intakeLambda, queryLambda: workflow.queryLambda,
});

cdk.Tags.of(app).add('Project', 'DocuFlow-AI');
cdk.Tags.of(app).add('Stage', stage);
cdk.Tags.of(app).add('ManagedBy', 'CDK');