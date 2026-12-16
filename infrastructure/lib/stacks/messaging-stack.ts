import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as events from 'aws-cdk-lib/aws-events';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';

interface MessagingStackProps extends cdk.StackProps { stage: string; }

export class MessagingStack extends cdk.Stack {
  public readonly eventBus: events.EventBus;
  public readonly notificationTopic: sns.Topic;
  public readonly processingQueue: sqs.Queue;
  public readonly dlq: sqs.Queue;

  constructor(scope: Construct, id: string, props: MessagingStackProps) {
    super(scope, id, props);

    // Dead Letter Queue — catches all failed messages after 3 retries
    this.dlq = new sqs.Queue(this, 'DeadLetterQueue', {
      queueName: 'docuflow-dlq-' + props.stage,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });

    // CloudWatch alarm fires when anything lands in DLQ
    new cloudwatch.Alarm(this, 'DlqAlarm', {
      metric: this.dlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 1,
      evaluationPeriods: 1,
      alarmDescription: 'Messages in DLQ — investigate failed processing jobs',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Main processing queue with DLQ
    this.processingQueue = new sqs.Queue(this, 'ProcessingQueue', {
      queueName: 'docuflow-processing-' + props.stage,
      visibilityTimeout: cdk.Duration.minutes(15),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: { queue: this.dlq, maxReceiveCount: 3 },
    });

    // Custom EventBridge event bus
    this.eventBus = new events.EventBus(this, 'DocuFlowBus', {
      eventBusName: 'docuflow-' + props.stage,
    });

    // Archive events for 30-day replay capability
    this.eventBus.archive('EventArchive', {
      archiveName: 'docuflow-archive-' + props.stage,
      retention: cdk.Duration.days(30),
      eventPattern: { source: ['docuflow.intake', 'docuflow.processor'] },
    });

    // SNS topic for fan-out notifications
    this.notificationTopic = new sns.Topic(this, 'NotificationTopic', {
      topicName: 'docuflow-notifications-' + props.stage,
      displayName: 'DocuFlow Processing Notifications',
    });

    // SNS → SQS subscription
    this.notificationTopic.addSubscription(
      new snsSubs.SqsSubscription(this.processingQueue)
    );

    new cdk.CfnOutput(this, 'EventBusArn', { value: this.eventBus.eventBusArn });
    new cdk.CfnOutput(this, 'NotificationTopicArn', { value: this.notificationTopic.topicArn });
    new cdk.CfnOutput(this, 'DlqUrl', { value: this.dlq.queueUrl });
  }
}
