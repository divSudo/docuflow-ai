import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import * as path from 'path';

interface WorkflowStackProps extends cdk.StackProps {
  stage: string;
  documentBucket: s3.Bucket;
  resultsBucket: s3.Bucket;
  jobTable: dynamodb.Table;
  notificationTopic: sns.Topic;
  dlq: sqs.Queue;
  dbSecret: secretsmanager.Secret;
}

export class WorkflowStack extends cdk.Stack {
  public readonly intakeLambda: lambdaNode.NodejsFunction;
  public readonly queryLambda: lambdaNode.NodejsFunction;
  public readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: WorkflowStackProps) {
    super(scope, id, props);

    const commonEnv = {
      STAGE: props.stage,
      JOB_TABLE: props.jobTable.tableName,
      DOCUMENT_BUCKET: props.documentBucket.bucketName,
      RESULTS_BUCKET: props.resultsBucket.bucketName,
      NOTIFICATION_TOPIC_ARN: props.notificationTopic.topicArn,
      DB_SECRET_ARN: props.dbSecret.secretArn,
      REGION: this.region,
    };

    const bundling = { minify: true, sourceMap: true, externalModules: ['@aws-sdk/*'] };

    // ── Lambda: Intake ──
    this.intakeLambda = new lambdaNode.NodejsFunction(this, 'IntakeLambda', {
      entry: path.join(__dirname, '../../../services/document-intake/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      environment: commonEnv,
      bundling,
      projectRoot: path.join(__dirname, '../../..'),
      depsLockFilePath: path.join(__dirname, '../../../package-lock.json'),
      description: 'POST /documents — accepts upload, writes to S3, publishes to EventBridge',
    });
    props.documentBucket.grantPut(this.intakeLambda);
    props.jobTable.grantWriteData(this.intakeLambda);

    // ── Lambda: Text Extractor ──
    const extractorLambda = new lambdaNode.NodejsFunction(this, 'ExtractorLambda', {
      entry: path.join(__dirname, '../../../services/text-extractor/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.minutes(5),
      memorySize: 512,
      environment: commonEnv,
      bundling,
      projectRoot: path.join(__dirname, '../../..'),
      depsLockFilePath: path.join(__dirname, '../../../package-lock.json'),
    });
    props.documentBucket.grantRead(extractorLambda);
    props.jobTable.grantWriteData(extractorLambda);

    // ── Lambda: AI Analyzer (Bedrock) ──
    const aiAnalyzerLambda = new lambdaNode.NodejsFunction(this, 'AiAnalyzerLambda', {
      entry: path.join(__dirname, '../../../services/ai-analyzer/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.minutes(3),
      memorySize: 512,
      environment: { ...commonEnv, BEDROCK_MODEL_ID: 'anthropic.claude-3-haiku-20240307-v1:0' },
      bundling,
      projectRoot: path.join(__dirname, '../../..'),
      depsLockFilePath: path.join(__dirname, '../../../package-lock.json'),
      description: 'Calls AWS Bedrock Claude for document summarization + classification',
    });
    // Least-privilege: only invoke this specific Bedrock model
    aiAnalyzerLambda.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['bedrock:InvokeModel'],
      resources: ['arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-haiku-20240307-v1:0'],
    }));
    props.resultsBucket.grantPut(aiAnalyzerLambda);
    props.dbSecret.grantRead(aiAnalyzerLambda);
    props.jobTable.grantWriteData(aiAnalyzerLambda);

    // ── Lambda: Notifier ──
    const notifierLambda = new lambdaNode.NodejsFunction(this, 'NotifierLambda', {
      entry: path.join(__dirname, '../../../services/notifier/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 128,
      environment: commonEnv,
      bundling,
      projectRoot: path.join(__dirname, '../../..'),
      depsLockFilePath: path.join(__dirname, '../../../package-lock.json'),
    });
    props.notificationTopic.grantPublish(notifierLambda);
    props.jobTable.grantWriteData(notifierLambda);

    // ── Lambda: Query API ──
    this.queryLambda = new lambdaNode.NodejsFunction(this, 'QueryLambda', {
      entry: path.join(__dirname, '../../../services/query-api/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: commonEnv,
      bundling,
      projectRoot: path.join(__dirname, '../../..'),
      depsLockFilePath: path.join(__dirname, '../../../package-lock.json'),
    });
    props.jobTable.grantReadData(this.queryLambda);
    props.resultsBucket.grantRead(this.queryLambda);
    props.dbSecret.grantRead(this.queryLambda);

    // ── Step Functions Workflow ──
    const extractStep = new tasks.LambdaInvoke(this, 'ExtractText', {
      lambdaFunction: extractorLambda,
      resultPath: '$.extraction',
    }).addRetry({ maxAttempts: 3, backoffRate: 2, interval: cdk.Duration.seconds(10) });

    const analyzeStep = new tasks.LambdaInvoke(this, 'AnalyzeWithAI', {
      lambdaFunction: aiAnalyzerLambda,
      resultPath: '$.analysis',
    }).addRetry({ maxAttempts: 2, backoffRate: 2, interval: cdk.Duration.seconds(30) });

    const notifySuccess = new tasks.LambdaInvoke(this, 'NotifySuccess', {
      lambdaFunction: notifierLambda,
      resultPath: '$.notification',
    });

    const notifyFailure = new tasks.LambdaInvoke(this, 'NotifyFailure', {
      lambdaFunction: notifierLambda,
      resultPath: '$.notification',
    });

    const success = new sfn.Succeed(this, 'JobComplete');
    const failure = new sfn.Fail(this, 'JobFailed', { cause: 'Processing failed — check CloudWatch' });

    // Wire the workflow
    notifyFailure.next(failure); // wire once
    extractStep.addCatch(notifyFailure, { resultPath: '$.error' });
    analyzeStep.addCatch(notifyFailure, { resultPath: '$.error' });

    const definition = extractStep.next(analyzeStep).next(notifySuccess).next(success);

    this.stateMachine = new sfn.StateMachine(this, 'ProcessingWorkflow', {
      stateMachineName: 'docuflow-processing-' + props.stage,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: cdk.Duration.minutes(15),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, 'SfnLogs', {
          logGroupName: '/aws/states/docuflow-' + props.stage,
          retention: logs.RetentionDays.ONE_WEEK,
        }),
        level: sfn.LogLevel.ALL,
      },
    });

    // ── EventBridge Rule: S3 upload → Step Functions ──
    new events.Rule(this, 'S3UploadRule', {
      ruleName: 'docuflow-s3-upload-' + props.stage,
      description: 'Routes S3 document uploads → Step Functions workflow',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [props.documentBucket.bucketName] },
          object: { key: [{ prefix: 'uploads/' }] },
        },
      },
      targets: [new targets.SfnStateMachine(this.stateMachine, {
        input: events.RuleTargetInput.fromObject({
          jobId: events.EventField.fromPath('$.detail.object.key'),
          s3Key: events.EventField.fromPath('$.detail.object.key'),
          s3Bucket: events.EventField.fromPath('$.detail.bucket.name'),
        }),
        deadLetterQueue: props.dlq,
      })],
    });

    new cdk.CfnOutput(this, 'StateMachineArn', { value: this.stateMachine.stateMachineArn });
  }
}
