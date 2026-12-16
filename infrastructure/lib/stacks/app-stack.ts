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
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';
import * as path from 'path';

interface AppStackProps extends cdk.StackProps {
  stage: string;
  documentBucket: s3.Bucket;
  resultsBucket: s3.Bucket;
  jobTable: dynamodb.Table;
  dbSecret: secretsmanager.Secret;
}

export class AppStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);

    const { stage, documentBucket, resultsBucket, jobTable, dbSecret } = props;

    // ── DLQ ──
    const dlq = new sqs.Queue(this, 'DLQ', {
      queueName: 'docuflow-dlq-' + stage,
      retentionPeriod: cdk.Duration.days(14),
    });
    new cloudwatch.Alarm(this, 'DlqAlarm', {
      metric: dlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 1, evaluationPeriods: 1,
      alarmDescription: 'Messages in DLQ — investigate failed jobs',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // ── SNS Topic ──
    const notificationTopic = new sns.Topic(this, 'NotificationTopic', {
      topicName: 'docuflow-notifications-' + stage,
    });

    // ── SQS + SNS subscription ──
    const processingQueue = new sqs.Queue(this, 'ProcessingQueue', {
      queueName: 'docuflow-processing-' + stage,
      visibilityTimeout: cdk.Duration.minutes(15),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    });
    notificationTopic.addSubscription(new snsSubs.SqsSubscription(processingQueue));

    // ── Shared Lambda config ──
    const commonEnv = {
      STAGE: stage,
      JOB_TABLE: jobTable.tableName,
      DOCUMENT_BUCKET: documentBucket.bucketName,
      RESULTS_BUCKET: resultsBucket.bucketName,
      NOTIFICATION_TOPIC_ARN: notificationTopic.topicArn,
      DB_SECRET_ARN: dbSecret.secretArn,
      REGION: this.region,
    };
    const projectRoot      = path.join(__dirname, '../../..');
    const depsLockFilePath = path.join(__dirname, '../../../package-lock.json');
    const bundling = { minify: true, sourceMap: false, externalModules: ['@aws-sdk/*'] };

    const makeFn = (id: string, entry: string, timeout: number, mem: number, extraEnv?: Record<string,string>) =>
      new lambdaNode.NodejsFunction(this, id, {
        entry: path.join(__dirname, '../../../services/' + entry),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(timeout),
        memorySize: mem,
        environment: { ...commonEnv, ...extraEnv },
        projectRoot,
        depsLockFilePath,
        bundling,
        logRetention: logs.RetentionDays.ONE_WEEK,
      });

    // ── Lambda functions ──
    const intakeFn   = makeFn('IntakeFn',   'document-intake/handler.ts',  30,  256);
    const extractFn  = makeFn('ExtractFn',  'text-extractor/handler.ts',   300, 512);
    const analyzeFn  = makeFn('AnalyzeFn',  'ai-analyzer/handler.ts',      180, 512,
      { BEDROCK_MODEL_ID: 'anthropic.claude-3-haiku-20240307-v1:0' });
    const notifyFn   = makeFn('NotifyFn',   'notifier/handler.ts',          30, 128);
    const queryFn    = makeFn('QueryFn',    'query-api/handler.ts',          10, 256);

    // Permissions
    documentBucket.grantPut(intakeFn);
    jobTable.grantWriteData(intakeFn);

    documentBucket.grantRead(extractFn);
    jobTable.grantWriteData(extractFn);

    resultsBucket.grantPut(analyzeFn);
    dbSecret.grantRead(analyzeFn);
    jobTable.grantWriteData(analyzeFn);
    analyzeFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: ['arn:aws:bedrock:' + this.region + '::foundation-model/anthropic.claude-3-haiku-20240307-v1:0'],
    }));

    notificationTopic.grantPublish(notifyFn);
    jobTable.grantWriteData(notifyFn);

    jobTable.grantReadData(queryFn);
    resultsBucket.grantRead(queryFn);
    dbSecret.grantRead(queryFn);

    // ── Step Functions ──
    const extractStep = new tasks.LambdaInvoke(this, 'ExtractText', {
      lambdaFunction: extractFn, resultPath: '$.extraction',
    }).addRetry({ maxAttempts: 3, backoffRate: 2, interval: cdk.Duration.seconds(10) });

    const analyzeStep = new tasks.LambdaInvoke(this, 'AnalyzeWithAI', {
      lambdaFunction: analyzeFn, resultPath: '$.analysis',
    }).addRetry({ maxAttempts: 2, backoffRate: 2, interval: cdk.Duration.seconds(30) });

    const notifySuccess = new tasks.LambdaInvoke(this, 'NotifySuccess', {
      lambdaFunction: notifyFn, resultPath: '$.notification',
    });
    const notifyFailure = new tasks.LambdaInvoke(this, 'NotifyFailure', {
      lambdaFunction: notifyFn, resultPath: '$.notification',
    });
    const success = new sfn.Succeed(this, 'JobComplete');
    const failure = new sfn.Fail(this, 'JobFailed', { cause: 'Processing failed' });

    notifyFailure.next(failure);
    extractStep.addCatch(notifyFailure, { resultPath: '$.error' });
    analyzeStep.addCatch(notifyFailure, { resultPath: '$.error' });

    const stateMachine = new sfn.StateMachine(this, 'Workflow', {
      stateMachineName: 'docuflow-' + stage,
      definitionBody: sfn.DefinitionBody.fromChainable(
        extractStep.next(analyzeStep).next(notifySuccess).next(success)
      ),
      timeout: cdk.Duration.minutes(15),
      tracingEnabled: true,
    });

    // ── EventBridge: S3 → Step Functions ──
    new events.Rule(this, 'S3UploadRule', {
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: {
          bucket: { name: [documentBucket.bucketName] },
          object: { key: [{ prefix: 'uploads/' }] },
        },
      },
      targets: [new targets.SfnStateMachine(stateMachine, {
        input: events.RuleTargetInput.fromObject({
          jobId: events.EventField.fromPath('$.detail.object.key'),
          s3Key: events.EventField.fromPath('$.detail.object.key'),
          s3Bucket: events.EventField.fromPath('$.detail.bucket.name'),
        }),
        deadLetterQueue: dlq,
      })],
    });

    // ── API Gateway ──
    const api = new apigateway.RestApi(this, 'Api', {
      restApiName: 'docuflow-api-' + stage,
      deployOptions: {
        stageName: stage,
        metricsEnabled: true,
        tracingEnabled: true,
        throttlingRateLimit: 100,
        throttlingBurstLimit: 200,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ['GET','POST','OPTIONS'],
      },
    });

    const docs = api.root.addResource('documents');
    docs.addMethod('POST', new apigateway.LambdaIntegration(intakeFn));
    docs.addMethod('GET',  new apigateway.LambdaIntegration(queryFn));
    docs.addResource('{jobId}').addMethod('GET', new apigateway.LambdaIntegration(queryFn));

    new cdk.CfnOutput(this, 'ApiUrl',          { value: api.url });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: stateMachine.stateMachineArn });
    new cdk.CfnOutput(this, 'DlqUrl',          { value: dlq.queueUrl });
  }
}
