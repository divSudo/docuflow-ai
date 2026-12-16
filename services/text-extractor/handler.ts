import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

const s3  = new S3Client({ region: process.env.REGION });
const ddb = new DynamoDBClient({ region: process.env.REGION });

export const handler = async (event: any) => {
  const { jobId, s3Key, s3Bucket } = event;

  await ddb.send(new UpdateItemCommand({
    TableName: process.env.JOB_TABLE!,
    Key: { jobId: { S: jobId } },
    UpdateExpression: 'SET #s = :s, updatedAt = :t',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':s': { S: 'EXTRACTING' }, ':t': { S: new Date().toISOString() } },
  }));

  const obj = await s3.send(new GetObjectCommand({ Bucket: s3Bucket, Key: s3Key }));
  const rawText = await obj.Body?.transformToString() ?? '';
  const wordCount = rawText.trim().split(' ').filter(Boolean).length;

  console.log(JSON.stringify({ jobId, wordCount, action: 'text_extracted' }));
  return { ...event, extraction: { rawText: rawText.slice(0, 50000), wordCount, pageCount: 1, extractedAt: new Date().toISOString() } };
};
