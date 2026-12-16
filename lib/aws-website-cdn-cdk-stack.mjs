import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import {NodejsFunction} from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import {RequireCloudFrontLogging} from './require-cloudfront-logging.mjs';
import {RequireCacheTokenFunction} from './require-cache-token-function.mjs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import {readFileSync} from 'node:fs';

export class AwsWebsiteCdnCdkStack extends cdk.Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    // Temporary, for the move between accounts: `npm run deploy:before-move` stands this stack up
    // beside the old account's live one, which still holds the six names. Remove with every use
    // below once the final form is live.
    const beforeMove = this.node.tryGetContext('beforeMove') === 'true';

    // Both buckets outlive the stack; a failed first deploy takes them with it, since a leftover
    // would hold the name the next try needs.
    const bucketDefaults = {
      bucketNamespace: s3.BucketNamespace.ACCOUNT_REGIONAL,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, // S3's default, pinned
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    };
    const bucket = new s3.Bucket(this, 'content', {...bucketDefaults, bucketNamePrefix: 'lazutkin-com'});
    // The raw logs hold client IPs, so they expire for good: never version this bucket.
    const logsBucket = new s3.Bucket(this, 'logs', {
      ...bucketDefaults,
      bucketNamePrefix: 'lazutkin-com-logs',
      lifecycleRules: [
        {id: 'expire-cf-logs-v2-14d', prefix: 'cloudfront-v2/', expiration: cdk.Duration.days(14)},
        // blog-hugo's dated copies of its statistics database
        {id: 'expire-db-history-30d', prefix: 'db/history/', expiration: cdk.Duration.days(30)},
      ],
    });
    logsBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSLogsDeliveryWrite',
        principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
        actions: ['s3:PutObject'],
        resources: [logsBucket.arnForObjects('cloudfront-v2/*')],
        conditions: {
          StringEquals: {'s3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceAccount': this.account},
          ArnLike: {'aws:SourceArn': `arn:aws:logs:${this.region}:${this.account}:delivery-source:*`},
        },
      }),
    );

    const expectedSecret = ssm.StringParameter.valueForStringParameter(this, '/blog/origin-verify');
    // The ACM cert is external to this stack (pre-existing, us-east-1). Its ARN carries the
    // account id, so it's read from SSM (same mechanism as the secret) rather than hardcoded.
    const certArn = ssm.StringParameter.valueForStringParameter(this, '/blog/cert-arn');

    const fn = new NodejsFunction(this, 'aws-website-cdn-cdk', {
      runtime: lambda.Runtime.NODEJS_LATEST,
      entry: 'lambda/index.mjs',
      environment: {
        BUCKET: bucket.bucketName,
        PREFIX: '/',
        CACHE_PERIOD: String(60 * 60 * 24 * 3), // 3d
        EXPECTED_SECRET: expectedSecret,
      },
      bundling: {
        minify: true,
        sourceMap: true,
      },
      logGroup: new logs.LogGroup(this, 'aws-website-cdn-cdk-logs', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      }),
      // A new account's Lambda limit leaves no room for a reservation. Back to a plain 100 once
      // AWS raises it, and before any name moves.
      reservedConcurrentExecutions: beforeMove ? undefined : 100,
    });
    // GetObject only, never s3:ListBucket (least privilege): a miss is then a 403, which
    // isMissing in lambda/index.mjs treats as absent. Vault: s3-accessdenied-vs-nosuchkey.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject'],
        resources: [bucket.arnForObjects('*')],
      }),
    );

    const api = new apigateway.RestApi(this, 'aws-website-cdn-cdk-endpoint', {
      restApiName: 'aws-website-cdn-cdk-api',
      description: 'Micro AWS Website CDN with CDK API for serving static website content via CloudFront',
      binaryMediaTypes: ['*/*'],
    });

    const proxyResource = api.root.addProxy({
      defaultIntegration: new apigateway.LambdaIntegration(fn),
      anyMethod: false,
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'HEAD', 'OPTIONS'],
        allowHeaders: apigateway.Cors.DEFAULT_HEADERS,
      },
    });
    proxyResource.addMethod('GET', new apigateway.LambdaIntegration(fn));
    // HEAD needs an explicit method (anyMethod is false); without it API Gateway
    // 403s HEAD before the Lambda, even though CloudFront forwards GET+HEAD.
    proxyResource.addMethod('HEAD', new apigateway.LambdaIntegration(fn));

    // Viewer-request CloudFront Function (cf/normalize.js): 301s any non-canonical Host to
    // www.lazutkin.com, then writes the x-cache-variant token the cache policy below keys on
    // (Tier 1, live since 2026-07-01). One function — CloudFront allows a
    // single viewer-request association per behavior, so the redirect lives with the token.
    // Design: projects/aws-website-cdn-cdk/decisions § Tier 1.
    const normalizeSource = readFileSync(new URL('../cf/normalize.js', import.meta.url), 'utf8');
    const normalizeFn = new cloudfront.CfnFunction(this, 'aws-website-cdn-cdk-normalize', {
      name: 'aws-website-cdn-cdk-normalize',
      autoPublish: true,
      functionConfig: {
        comment: 'Canonical-host 301 + Accept to the access log + Accept/Accept-Encoding/.jxl → x-cache-variant cache-key token',
        runtime: 'cloudfront-js-2.0',
      },
      // Before the move, the distribution's own hostname serves the site too, so it can be checked.
      functionCode: beforeMove
        ? normalizeSource.replace('if (host !== CANONICAL_HOST) {', "if (host !== CANONICAL_HOST && !host.endsWith('.cloudfront.net')) {")
        : normalizeSource,
    });
    // The Lambda updates first, for every token change: an old Lambda ignores a new char,
    // and its answer would cache for 3 days under the key the new char made.
    normalizeFn.addResourceDependency(fn.node.defaultChild);

    // includeSubdomains stays false on purpose: CAA/HSTS inherit down, and
    // christi.lazutkin.com is Christina's Cargo-hosted site — no per-subdomain
    // override exists (it's a CNAME), so binding it here would be permanent.
    // preload likewise off: submission is effectively irreversible.
    const securityHeaders = new cloudfront.CfnResponseHeadersPolicy(this, 'aws-website-cdn-cdk-headers', {
      responseHeadersPolicyConfig: {
        name: 'aws-website-cdn-cdk-security-headers',
        comment: 'HSTS (apex-only by design) + nosniff/referrer/frame',
        securityHeadersConfig: {
          strictTransportSecurity: {
            accessControlMaxAgeSec: 31536000, // 1 year
            includeSubdomains: false,
            preload: false,
            override: true,
          },
          contentTypeOptions: {override: true}, // nosniff
          referrerPolicy: {referrerPolicy: 'strict-origin-when-cross-origin', override: true},
          frameOptions: {frameOption: 'DENY', override: true},
        },
      },
    });

    // The token alone keys the cache: raw Accept strings split one capability set into many
    // entries. Headers outside the key don't reach the origin, and the Lambda reads only the
    // token. The Accept-Encoding flags turn on CloudFront's own compression; zstd rides past
    // their normalization in the token. Without the function every client shares one entry:
    // RequireCacheTokenFunction fails synth if it leaves. Don't re-add Origin or Referer for CORS:
    // they shredded the cache (~60% HTML miss) for zero use.
    const cachePolicy = new cloudfront.CfnCachePolicy(this, 'aws-website-cdn-cdk-cache-policy', {
      cachePolicyConfig: {
        name: 'aws-website-cdn-cdk-token-key',
        comment: 'x-cache-variant token + normalized Accept-Encoding',
        minTtl: 0,
        defaultTtl: 86400, // 1 day
        maxTtl: 31536000, // 1 year
        parametersInCacheKeyAndForwardedToOrigin: {
          enableAcceptEncodingGzip: true,
          enableAcceptEncodingBrotli: true,
          headersConfig: {headerBehavior: 'whitelist', headers: ['x-cache-variant']},
          cookiesConfig: {cookieBehavior: 'none'},
          queryStringsConfig: {queryStringBehavior: 'none'},
        },
      },
    });

    const distribution = new cloudfront.CfnDistribution(this, 'aws-website-cdn-cdk-distribution', {
      distributionConfig: {
        enabled: true,
        // .org/.net exist only to redirect here; normalize.js 301s every
        // non-canonical host to www.lazutkin.com. The cert in SSM
        // /blog/cert-arn must carry all six or CloudFront rejects the update.
        aliases: beforeMove ? undefined : ['www.lazutkin.com', 'lazutkin.com', 'www.lazutkin.org', 'lazutkin.org', 'www.lazutkin.net', 'lazutkin.net'],
        defaultRootObject: 'index.html',
        priceClass: 'PriceClass_All',
        httpVersion: 'http2and3',
        ipv6Enabled: true,

        origins: [
          {
            id: 'S3-www.lazutkin.com',
            domainName: `${api.restApiId}.execute-api.${this.region}.amazonaws.com`, // this stack's API Gateway
            originPath: '/prod',
            customOriginConfig: {
              httpPort: 80,
              httpsPort: 443,
              originProtocolPolicy: 'https-only',
              originSslProtocols: ['TLSv1.2'],
              originReadTimeout: 30,
              originKeepaliveTimeout: 5,
            },
            originCustomHeaders: [
              {headerName: 'x-origin-verify', headerValue: expectedSecret}, // SSM /blog/origin-verify
            ],
          },
        ],

        defaultCacheBehavior: {
          targetOriginId: 'S3-www.lazutkin.com',
          viewerProtocolPolicy: 'redirect-to-https',
          allowedMethods: ['GET', 'HEAD'],
          cachedMethods: ['GET', 'HEAD'],
          compress: true,
          functionAssociations: [{eventType: 'viewer-request', functionArn: normalizeFn.attrFunctionArn}],
          responseHeadersPolicyId: securityHeaders.attrId,
          cachePolicyId: cachePolicy.attrId,
        },

        customErrorResponses: [
          {
            errorCode: 404,
            responsePagePath: '/404.html',
            responseCode: 404,
            errorCachingMinTtl: 300,
          },
        ],

        viewerCertificate: {
          acmCertificateArn: certArn,
          sslSupportMethod: 'sni-only',
          minimumProtocolVersion: 'TLSv1.2_2021',
        },
      },
    });
    // A stack delete never removes the live CDN; a failed first deploy leaves no orphan.
    distribution.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN_EXCEPT_ON_CREATE;
    distribution.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;

    // Standard logging v2 (CloudWatch vended-log delivery) — the only access-log
    // stream since the 2026-07-14 ingest cutover retired legacy. Prefix rides in
    // the destination ARN; outputFormat is frozen at creation — delete + recreate
    // to change it.
    const deliverySource = new logs.CfnDeliverySource(this, 'aws-website-cdn-cdk-access-logs-source', {
      name: 'aws-website-cdn-cdk-access-logs',
      logType: 'ACCESS_LOGS',
      resourceArn: `arn:aws:cloudfront::${this.account}:distribution/${distribution.ref}`,
    });
    const deliveryDestination = new logs.CfnDeliveryDestination(this, 'aws-website-cdn-cdk-access-logs-destination', {
      name: 'aws-website-cdn-cdk-access-logs-s3',
      outputFormat: 'w3c',
      destinationResourceArn: logsBucket.arnForObjects('cloudfront-v2'),
    });
    const delivery = new logs.CfnDelivery(this, 'aws-website-cdn-cdk-access-logs-delivery', {
      deliverySourceName: deliverySource.name,
      deliveryDestinationArn: deliveryDestination.attrArn,
      fieldDelimiter: '\t',
      // The bin/analyze-logs ingested set + c-country/asn; cs-uri-query, cs(Cookie),
      // and x-forwarded-for are excluded at the source (no PII at rest).
      // viewer-request-log-data carries only the viewer's Accept (cf/normalize.js).
      recordFields: [
        'date',
        'time',
        'x-edge-location',
        'sc-bytes',
        'c-ip',
        'cs-method',
        'cs-uri-stem',
        'sc-status',
        'cs(Referer)',
        'cs(User-Agent)',
        'x-edge-result-type',
        'x-host-header',
        'ssl-protocol',
        'time-to-first-byte',
        'c-country',
        'asn',
        'sc-content-type',
        'viewer-request-log-data',
      ],
    });
    delivery.addResourceDependency(deliverySource);
    // must follow the bucket policy: with none, AWS writes its own as the delivery is made
    delivery.node.addDependency(logsBucket.policy);

    cdk.Aspects.of(this).add(new RequireCloudFrontLogging());
    cdk.Aspects.of(this).add(new RequireCacheTokenFunction());
  }
}
