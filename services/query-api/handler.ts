import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, GetItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const ddb = new DynamoDBClient({ region: process.env.REGION });
const s3 = new S3Client({ region: process.env.REGION });

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const jobId = event.pathParameters?.jobId;

  // GET /documents — list recent jobs
  if (!jobId) {
    const status = event.queryStringParameters?.status;
    return listJobs(status);
  }

  // GET /documents/{jobId} — single job status + results
  try {
    const item = await ddb.send(new GetItemCommand({
      TableName: process.env.JOB_TABLE!,
      Key: { jobId: { S: jobId } },
    }));

    if (!item.Item) {
      return { statusCode: 404, body: JSON.stringify({ error: 'Job not found' }) };
    }

    const job = unmarshall(item.Item);

    // If complete, generate presigned URL for result download
    let resultUrl: string | undefined;
    if (job.status === 'COMPLETE' && job.s3ResultKey) {
      resultUrl = await getSignedUrl(s3, new GetObjectCommand({
        Bucket: process.env.RESULTS_BUCKET!,
        Key: job.s3ResultKey,
      }), { expiresIn: 3600 }); // 1-hour presigned URL
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...job, resultUrl }),
    };
  } catch (err) {
    console.error('Query error:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};

async function listJobs(status?: string): Promise<APIGatewayProxyResult> {
  if (status) {
    // Query GSI by status
    const result = await ddb.send(new QueryCommand({
      TableName: process.env.JOB_TABLE!,
      IndexName: 'status-index',
      KeyConditionExpression: '#s = :s',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':s': { S: status } },
      Limit: 50,
      ScanIndexForward: false,
    }));
    return { statusCode: 200, body: JSON.stringify({ jobs: result.Items?.map(unmarshall) ?? [] }) };
  }
  return { statusCode: 400, body: JSON.stringify({ error: 'status query param required for listing' }) };
}

function unmarshall(item: Record<string, any>): Record<string, any> {
  return Object.fromEntries(
    Object.entries(item).map(([k, v]) => [k, v.S ?? v.N ?? v.BOOL ?? v.L ?? v.M])
  );
}
