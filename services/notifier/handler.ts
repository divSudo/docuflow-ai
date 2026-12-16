import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

const sns = new SNSClient({ region: process.env.REGION });
const ddb = new DynamoDBClient({ region: process.env.REGION });

export const handler = async (event: any) => {
  const { jobId } = event;
  const isFailure = !!event.error;
  const status = isFailure ? 'FAILED' : 'COMPLETE';

  // Publish to SNS — downstream subscribers (email, SQS, webhooks) receive this
  await sns.send(new PublishCommand({
    TopicArn: process.env.NOTIFICATION_TOPIC_ARN!,
    Subject: `DocuFlow: Job ${status} — ${jobId}`,
    Message: JSON.stringify({
      jobId,
      status,
      documentType: event.analysis?.Payload?.analysisResult?.documentType,
      summary:      event.analysis?.Payload?.analysisResult?.summary,
      s3ResultKey:  event.analysis?.Payload?.s3ResultKey,
      error:        event.error?.Cause,
      timestamp:    new Date().toISOString(),
    }),
    MessageAttributes: {
      status:       { DataType: 'String', StringValue: status },
      documentType: { DataType: 'String', StringValue: event.analysis?.Payload?.analysisResult?.documentType ?? 'UNKNOWN' },
    },
  }));

  // Final DynamoDB status update
  await ddb.send(new UpdateItemCommand({
    TableName: process.env.JOB_TABLE!,
    Key: { jobId: { S: jobId } },
    UpdateExpression: 'SET #s = :s, completedAt = :t',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':s': { S: status },
      ':t': { S: new Date().toISOString() },
    },
  }));

  console.log(JSON.stringify({ jobId, status, action: 'notification_sent' }));
  return { jobId, status, notified: true };
};
