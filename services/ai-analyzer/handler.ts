import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { WorkflowInput, AIAnalysisResult, DocumentType } from '../../shared/types';

const bedrock = new BedrockRuntimeClient({ region: process.env.REGION });
const s3 = new S3Client({ region: process.env.REGION });
const ddb = new DynamoDBClient({ region: process.env.REGION });

const MODEL_ID = process.env.BEDROCK_MODEL_ID!;

export const handler = async (event: WorkflowInput & { extraction: { Payload: { rawText: string } } }) => {
  const { jobId, s3Bucket } = event;
  const rawText = event.extraction.Payload.rawText;

  // Update job status
  await updateJobStatus(jobId, 'ANALYZING');

  // Build structured prompt for Bedrock
  const prompt = buildAnalysisPrompt(rawText);

  // Call Bedrock (Claude claude-3-haiku)
  const bedrockResponse = await bedrock.send(new InvokeModelCommand({
    modelId: MODEL_ID,
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    }),
  }));

  const responseBody = JSON.parse(Buffer.from(bedrockResponse.body).toString());
  const aiText = responseBody.content[0].text;

  // Parse structured JSON response from Claude
  let parsed: any;
  try {
    // Claude returns JSON inside markdown code block — extract it
    const jsonMatch = aiText.match(/```json
([sS]*?)
```/) || [null, aiText];
    parsed = JSON.parse(jsonMatch[1]);
  } catch {
    parsed = { summary: aiText, documentType: 'OTHER', confidence: 0.5, entities: {}, complianceFlags: [] };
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
    promptTokens:     responseBody.usage?.input_tokens ?? 0,
    completionTokens: responseBody.usage?.output_tokens ?? 0,
  };

  // Write result JSON to S3
  const s3ResultKey = `results/${jobId}/analysis.json`;
  await s3.send(new PutObjectCommand({
    Bucket: process.env.RESULTS_BUCKET!,
    Key: s3ResultKey,
    Body: JSON.stringify(result, null, 2),
    ContentType: 'application/json',
  }));

  // Update job in DynamoDB
  await updateJobStatus(jobId, 'COMPLETE', {
    documentType: result.documentType,
    summary: result.summary,
    s3ResultKey,
  });

  console.log(JSON.stringify({ jobId, documentType: result.documentType, action: 'ai_analysis_complete' }));
  return { ...event, analysisResult: result, s3ResultKey };
};

function buildAnalysisPrompt(text: string): string {
  const truncated = text.slice(0, 8000); // Stay within token limits
  return `Analyze the following document and return a JSON object with this exact structure:

\`\`\`json
{
  "summary": "3-sentence summary of the document",
  "documentType": "CONTRACT|INVOICE|REPORT|MEDICAL|LEGAL|OTHER",
  "confidence": 0.95,
  "entities": {
    "names": ["person names found"],
    "dates": ["dates found"],
    "amounts": ["dollar amounts found"],
    "organizations": ["company/org names found"]
  },
  "complianceFlags": ["PII_DETECTED|CONFIDENTIAL|FINANCIAL_DATA|HEALTH_DATA if present"]
}
\`\`\`

Document text:
---
${truncated}
---

Return only the JSON object, no other text.`;
}

async function updateJobStatus(jobId: string, status: string, extra?: Record<string, string>) {
  const updates: string[] = ['#s = :s', 'updatedAt = :t'];
  const names: Record<string, string> = { '#s': 'status' };
  const values: Record<string, any> = {
    ':s': { S: status },
    ':t': { S: new Date().toISOString() },
  };
  if (extra) {
    Object.entries(extra).forEach(([k, v]) => {
      updates.push(`${k} = :${k}`);
      values[`:${k}`] = { S: v };
    });
  }
  await ddb.send(new UpdateItemCommand({
    TableName: process.env.JOB_TABLE!,
    Key: { jobId: { S: jobId } },
    UpdateExpression: 'SET ' + updates.join(', '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}
