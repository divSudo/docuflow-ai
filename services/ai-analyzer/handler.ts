import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { WorkflowInput, AIAnalysisResult, DocumentType } from '../../shared/types';

const bedrock = new BedrockRuntimeClient({ region: process.env.REGION });
const s3  = new S3Client({ region: process.env.REGION });
const ddb = new DynamoDBClient({ region: process.env.REGION });

const MODEL_ID = process.env.BEDROCK_MODEL_ID!;

export const handler = async (event: WorkflowInput & { extraction: { Payload: { rawText: string } } }) => {
  const { jobId } = event;
  const rawText = event.extraction?.Payload?.rawText ?? '';

  await updateJobStatus(jobId, 'ANALYZING');

  const prompt = buildPrompt(rawText);

  const bedrockResp = await bedrock.send(new InvokeModelCommand({
    modelId: MODEL_ID,
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    }),
  }));

  const body    = JSON.parse(Buffer.from(bedrockResp.body).toString());
  const aiText: string = body.content[0].text;

  // Extract JSON — Claude wraps it in code fence; use string split instead of regex with backticks
  let parsed: any = {};
  try {
    const fence  = '``';
    const start  = aiText.indexOf(fence + 'json');
    const end    = start > -1 ? aiText.indexOf(fence, start + 7) : -1;
    const jsonStr = start > -1 && end > -1 ? aiText.slice(start + 7, end).trim() : aiText.trim();
    parsed = JSON.parse(jsonStr);
  } catch {
    parsed = { summary: aiText.slice(0, 300), documentType: 'OTHER', confidence: 0.5, entities: {}, complianceFlags: [] };
  }

  const result: AIAnalysisResult = {
    jobId,
    summary:          parsed.summary ?? '',
    documentType:     (parsed.documentType ?? 'OTHER') as DocumentType,
    confidence:       parsed.confidence ?? 0.8,
    entities: {
      names:         parsed.entities?.names ?? [],
      dates:         parsed.entities?.dates ?? [],
      amounts:       parsed.entities?.amounts ?? [],
      organizations: parsed.entities?.organizations ?? [],
    },
    complianceFlags:  parsed.complianceFlags ?? [],
    analyzedAt:       new Date().toISOString(),
    modelId:          MODEL_ID,
    promptTokens:     body.usage?.input_tokens ?? 0,
    completionTokens: body.usage?.output_tokens ?? 0,
  };

  const s3Key = 'results/' + jobId + '/analysis.json';
  await s3.send(new PutObjectCommand({
    Bucket: process.env.RESULTS_BUCKET!,
    Key: s3Key,
    Body: JSON.stringify(result, null, 2),
    ContentType: 'application/json',
  }));

  await updateJobStatus(jobId, 'COMPLETE', { documentType: result.documentType, summary: result.summary, s3ResultKey: s3Key });

  console.log(JSON.stringify({ jobId, documentType: result.documentType, action: 'ai_analysis_complete' }));
  return { ...event, analysisResult: result, s3ResultKey: s3Key };
};

function buildPrompt(text: string): string {
  const truncated = text.slice(0, 8000);
  return [
    'Analyze the following document and return a JSON object with this structure:',
    '{ "summary": "3-sentence summary", "documentType": "CONTRACT|INVOICE|REPORT|MEDICAL|LEGAL|OTHER",',
    '  "confidence": 0.95, "entities": { "names": [], "dates": [], "amounts": [], "organizations": [] },',
    '  "complianceFlags": [] }',
    '',
    'Document:',
    '---',
    truncated,
    '---',
    'Return only valid JSON, no markdown fencing.',
  ].join('\n');
}

async function updateJobStatus(jobId: string, status: string, extra?: Record<string, string>) {
  const exprParts = ['#s = :s', 'updatedAt = :t'];
  const names: Record<string, string> = { '#s': 'status' };
  const values: Record<string, any> = { ':s': { S: status }, ':t': { S: new Date().toISOString() } };
  if (extra) {
    Object.entries(extra).forEach(([k, v]) => { exprParts.push(k + ' = :' + k); values[':' + k] = { S: v }; });
  }
  await ddb.send(new UpdateItemCommand({
    TableName: process.env.JOB_TABLE!,
    Key: { jobId: { S: jobId } },
    UpdateExpression: 'SET ' + exprParts.join(', '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}
