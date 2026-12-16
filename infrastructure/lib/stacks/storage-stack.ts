import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

interface StorageStackProps extends cdk.StackProps { stage: string; }

export class StorageStack extends cdk.Stack {
  public readonly documentBucket: s3.Bucket;
  public readonly resultsBucket: s3.Bucket;
  public readonly jobTable: dynamodb.Table;
  public readonly dbSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);

    // S3: Raw document uploads — EventBridge enabled so S3 events flow automatically
    this.documentBucket = new s3.Bucket(this, 'DocumentBucket', {
      bucketName: 'docuflow-documents-' + props.stage + '-' + this.account,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      eventBridgeEnabled: true,
      lifecycleRules: [{
        expiration: cdk.Duration.days(90),
        transitions: [{ storageClass: s3.StorageClass.INFREQUENT_ACCESS, transitionAfter: cdk.Duration.days(30) }],
      }],
    });

    // S3: AI analysis results
    this.resultsBucket = new s3.Bucket(this, 'ResultsBucket', {
      bucketName: 'docuflow-results-' + props.stage + '-' + this.account,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    // DynamoDB: job tracking — PAY_PER_REQUEST, GSI on status for queries
    this.jobTable = new dynamodb.Table(this, 'JobTable', {
      tableName: 'docuflow-jobs-' + props.stage,
      partitionKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecovery: true,
    });

    this.jobTable.addGlobalSecondaryIndex({
      indexName: 'status-index',
      partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'submittedAt', type: dynamodb.AttributeType.STRING },
    });

    // Secrets Manager: RDS credentials (auto-rotated)
    this.dbSecret = new secretsmanager.Secret(this, 'DbSecret', {
      secretName: 'docuflow/rds/' + props.stage,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'docuflow_app' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
    });

    new cdk.CfnOutput(this, 'DocumentBucketName', { value: this.documentBucket.bucketName });
    new cdk.CfnOutput(this, 'JobTableName', { value: this.jobTable.tableName });
  }
}
