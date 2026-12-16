# DocuFlow AI — Enterprise Event-Driven Document Intelligence Platform

> A production-grade AWS serverless application demonstrating enterprise architecture patterns:
> Lambda · API Gateway · EventBridge · SQS · Step Functions · S3 · RDS · Bedrock · CDK · TypeScript

---

## Architecture Overview

```
                          ┌─────────────────────────────────────────────────────┐
                          │                  AWS Cloud                           │
                          │                                                       │
  Client ──► API Gateway ──► Lambda (Intake) ──► S3 (upload)                    │
                          │        │                  │                           │
                          │        │            S3 Event                          │
                          │        │                  │                           │
                          │        ▼                  ▼                           │
                          │   DynamoDB          EventBridge                       │
                          │   (tracking)             │                            │
                          │                          │ Rule: doc.uploaded         │
                          │                          ▼                            │
                          │                  Step Functions                       │
                          │                  (Orchestrator)                       │
                          │                     │    │    │                       │
                          │            ┌────────┘    │    └────────┐              │
                          │            ▼             ▼             ▼              │
                          │      Lambda         Lambda         Lambda             │
                          │   (Extractor)    (AI Analyzer)  (Classifier)          │
                          │                       │                               │
                          │                  AWS Bedrock                          │
                          │                 (Claude claude-3-haiku)                        │
                          │                       │                               │
                          │                       ▼                               │
                          │                 RDS PostgreSQL                        │
                          │                 (Results store)                       │
                          │                       │                               │
                          │                       ▼                               │
                          │                 SNS → SQS                            │
                          │              (Notifications)  ◄── DLQ (failures)     │
                          └─────────────────────────────────────────────────────┘
```

---

## AWS Services Used

| Service | Purpose |
|---------|---------|
| **API Gateway** | REST API — document upload endpoint + query endpoints |
| **Lambda** | 5 functions: intake, extractor, AI analyzer, classifier, notifier |
| **S3** | Raw document storage + processed output storage |
| **EventBridge** | Event bus routing S3 upload events to Step Functions |
| **Step Functions** | Orchestrates multi-step processing workflow |
| **SQS** | Notification queue + Dead Letter Queue for failed jobs |
| **SNS** | Fan-out notifications (email, queue) |
| **RDS (PostgreSQL)** | Stores extracted text, AI analysis results, metadata |
| **DynamoDB** | Job tracking table (fast status lookups) |
| **AWS Bedrock** | Claude claude-3-haiku LLM for document summarization and classification |
| **IAM** | Least-privilege roles per Lambda function |
| **CDK** | Full infrastructure as code (TypeScript) |
| **Secrets Manager** | RDS credentials |
| **CloudWatch** | Logging, alarms, dashboards |

---

## Project Structure

```
docuflow-ai/
├── infrastructure/           # AWS CDK (IaC)
│   ├── bin/app.ts            # CDK entry point
│   ├── lib/
│   │   ├── stacks/
│   │   │   ├── storage-stack.ts     # S3, RDS, DynamoDB
│   │   │   ├── messaging-stack.ts   # EventBridge, SQS, SNS
│   │   │   ├── compute-stack.ts     # Lambda functions
│   │   │   ├── api-stack.ts         # API Gateway
│   │   │   └── workflow-stack.ts    # Step Functions
│   │   └── constructs/
│   │       └── secure-lambda.ts     # Reusable Lambda construct
│   ├── cdk.json
│   └── package.json
├── services/                 # Lambda function handlers
│   ├── document-intake/      # POST /documents
│   ├── text-extractor/       # Extracts text from S3 object
│   ├── ai-analyzer/          # Calls Bedrock for analysis
│   ├── classifier/           # Routes based on doc type
│   └── notifier/             # Sends SQS/SNS notifications
├── shared/
│   ├── types.ts              # Shared TypeScript types
│   ├── db-client.ts          # RDS connection pooling
│   └── bedrock-client.ts     # Bedrock wrapper
├── docs/
│   └── ARCHITECTURE.md       # Detailed design decisions
└── package.json
```

---

## Quick Start

```bash
# Install dependencies
npm install
cd infrastructure && npm install

# Bootstrap CDK (first time only)
npx cdk bootstrap aws://ACCOUNT_ID/us-east-1

# Deploy all stacks
npx cdk deploy --all

# Test the API
curl -X POST https://YOUR_API_ID.execute-api.us-east-1.amazonaws.com/prod/documents \
  -H "Content-Type: application/json" \
  -d '{"filename": "contract.pdf", "content": "base64_encoded_content", "type": "CONTRACT"}'

# Check job status
curl https://YOUR_API_ID.execute-api.us-east-1.amazonaws.com/prod/documents/{jobId}
```

---

## Key Design Decisions

### 1. Event-Driven over Synchronous
Document processing is async. The intake Lambda immediately returns a `jobId` and publishes to EventBridge. The client polls for status or subscribes to SNS. This decouples upload from processing — if Bedrock is slow, the API stays fast.

### 2. Step Functions for Orchestration
Using Step Functions instead of chained Lambdas because:
- Visual workflow debugging in AWS Console
- Built-in retry + exponential backoff
- Error handling per step (Textract failure ≠ whole job fails)
- Audit trail for compliance

### 3. Least-Privilege IAM
Each Lambda has its own role with only the permissions it needs:
- Intake Lambda: S3:PutObject, DynamoDB:PutItem
- AI Analyzer: Bedrock:InvokeModel, S3:GetObject
- Notifier: SNS:Publish, SQS:SendMessage

### 4. DLQ Strategy
Every SQS queue has a Dead Letter Queue. Failed messages after 3 retries go to DLQ, trigger a CloudWatch alarm, and are available for replay after root cause fix.

### 5. RDS vs DynamoDB Split
- **DynamoDB**: Job status tracking (high-throughput, key-value lookups)
- **RDS PostgreSQL**: Analysis results, full-text search, complex queries (JOIN on doc type, date ranges)

---

## AI Integration (AWS Bedrock)

The AI Analyzer Lambda calls Bedrock's Claude claude-3-haiku model to:
1. **Summarize** the document in 3 sentences
2. **Classify** document type (CONTRACT, INVOICE, REPORT, OTHER)
3. **Extract** key entities (names, dates, amounts)
4. **Flag** compliance keywords (PII, confidential markers)

Prompt engineering uses a structured JSON output format, validated before RDS insert.
