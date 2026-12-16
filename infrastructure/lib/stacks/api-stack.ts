import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

interface ApiStackProps extends cdk.StackProps {
  stage: string;
  intakeLambda: lambdaNode.NodejsFunction;
  queryLambda: lambdaNode.NodejsFunction;
}

export class ApiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const logGroup = new logs.LogGroup(this, 'ApiLogs', {
      logGroupName: '/aws/apigateway/docuflow-' + props.stage,
      retention: logs.RetentionDays.ONE_WEEK,
    });

    const api = new apigateway.RestApi(this, 'DocuFlowApi', {
      restApiName: 'docuflow-api-' + props.stage,
      description: 'DocuFlow AI — Document Intelligence Platform API',
      deployOptions: {
        stageName: props.stage,
        accessLogDestination: new apigateway.LogGroupLogDestination(logGroup),
        accessLogFormat: apigateway.AccessLogFormat.jsonWithStandardFields(),
        metricsEnabled: true,
        tracingEnabled: true, // X-Ray
        throttlingRateLimit: 100,
        throttlingBurstLimit: 200,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'Authorization'],
      },
    });

    // API key + usage plan for auth
    const apiKey = api.addApiKey('DocuFlowApiKey', { apiKeyName: 'docuflow-key-' + props.stage });
    const plan = api.addUsagePlan('UsagePlan', {
      name: 'docuflow-plan-' + props.stage,
      throttle: { rateLimit: 100, burstLimit: 200 },
      quota: { limit: 10000, period: apigateway.Period.MONTH },
    });
    plan.addApiKey(apiKey);
    plan.addApiStage({ stage: api.deploymentStage });

    // POST /documents
    const documents = api.root.addResource('documents');
    documents.addMethod('POST', new apigateway.LambdaIntegration(props.intakeLambda), {
      apiKeyRequired: true,
      requestValidator: new apigateway.RequestValidator(this, 'BodyValidator', {
        restApi: api, validateRequestBody: true,
      }),
    });

    // GET /documents?status=PENDING
    documents.addMethod('GET', new apigateway.LambdaIntegration(props.queryLambda), {
      apiKeyRequired: true,
      requestParameters: { 'method.request.querystring.status': false },
    });

    // GET /documents/{jobId}
    const job = documents.addResource('{jobId}');
    job.addMethod('GET', new apigateway.LambdaIntegration(props.queryLambda), { apiKeyRequired: true });

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url, description: 'Base API URL' });
    new cdk.CfnOutput(this, 'ApiKeyId', { value: apiKey.keyId, description: 'API Key ID (get value from console)' });
  }
}
