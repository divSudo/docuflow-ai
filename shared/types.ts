// Shared types across all Lambda functions and infrastructure

export type DocumentType = 'CONTRACT' | 'INVOICE' | 'REPORT' | 'MEDICAL' | 'LEGAL' | 'OTHER';
export type JobStatus = 'PENDING' | 'EXTRACTING' | 'ANALYZING' | 'CLASSIFYING' | 'COMPLETE' | 'FAILED';

export interface DocumentJob {
  jobId: string;
  filename: string;
  s3Key: string;
  s3Bucket: string;
  documentType?: DocumentType;
  status: JobStatus;
  submittedAt: string;
  completedAt?: string;
  error?: string;
}

export interface ExtractionResult {
  jobId: string;
  rawText: string;
  pageCount: number;
  wordCount: number;
  extractedAt: string;
}

export interface AIAnalysisResult {
  jobId: string;
  summary: string;
  documentType: DocumentType;
  confidence: number;
  entities: {
    names: string[];
    dates: string[];
    amounts: string[];
    organizations: string[];
  };
  complianceFlags: string[];
  analyzedAt: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
}

export interface NotificationPayload {
  jobId: string;
  status: JobStatus;
  documentType?: DocumentType;
  summary?: string;
  s3ResultKey?: string;
  timestamp: string;
}

// EventBridge event types
export interface DocumentUploadedEvent {
  source: 'docuflow.intake';
  'detail-type': 'DocumentUploaded';
  detail: {
    jobId: string;
    s3Key: string;
    s3Bucket: string;
    filename: string;
    contentType: string;
    sizeBytes: number;
  };
}

// Step Functions input/output
export interface WorkflowInput {
  jobId: string;
  s3Key: string;
  s3Bucket: string;
  filename: string;
}

export interface WorkflowOutput {
  jobId: string;
  status: JobStatus;
  analysisResult: AIAnalysisResult;
  s3ResultKey: string;
}
