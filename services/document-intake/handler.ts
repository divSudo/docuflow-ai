import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'crypto';

const s3 = new S3Client({ region: process.env.REGION });
const ddb = new DynamoDBClient({ region: process.env.REGION });

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const body = JSON.parse(event.body ?? '{}');
    const { filename, content, documentType = 'OTHER' } = body;

    if (!filename || !content) {
      return { statusCode: 400, body: JSON.stringify({ error: 'filename and content are required' }) };
    }

    const jobId = randomUUID();
    const s3Key = `uploads/${jobId}/${filename}`;
    const buffer = Buffer.from(content, 'base64');

    // 1. Write document to S3 — triggers EventBridge event
    await s3.send(new PutObjectCommand({
      Bucket: process.env.DOCUMENT_BUCKET!,
      Key: s3Key,
      Body: buffer,
      ContentType: 'application/octet-stream',
      Metadata: { jobId, filename, documentType },
    }));

    // 2. Create job tracking record in DynamoDB
    const now = new Date().toISOString();
    await ddb.send(new PutItemCommand({
      TableName: process.env.JOB_TABLE!,
      Item: {
        jobId:        { S: jobId },
        status:       { S: 'PENDING' },
        filename:     { S: filename },
        s3Key:        { S: s3Key },
        s3Bucket:     { S: process.env.DOCUMENT_BUCKET! },
        documentType: { S: documentType },
        submittedAt:  { S: now },
        ttl:          { N: String(Math.floor(Date.now() / 1000) + 86400 * 30) }, // 30-day TTL
      },
    }));

    console.log(JSON.stringify({ jobId, s3Key, action: 'document_uploaded' }));

    return {
      statusCode: 202,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId,
        status: 'PENDING',
        message: 'Document accepted for processing',
        statusUrl: `/documents/${jobId}`,
      }),
    };
  } catch (err) {
    console.error('Intake error:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};
