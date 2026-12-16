import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Template} from 'aws-cdk-lib/assertions';
import {AwsWebsiteCdnCdkStack} from '../lib/aws-website-cdn-cdk-stack.mjs';
import {makeApp} from './helpers/cdk-app.mjs';

const template = Template.fromStack(new AwsWebsiteCdnCdkStack(makeApp(), 'Test'));
const buckets = template.findResources('AWS::S3::Bucket');
const byPrefix = (prefix) => Object.entries(buckets).find(([, {Properties}]) => Properties.BucketNamePrefix === prefix);
const [contentId] = byPrefix('lazutkin-com');
const [logsId, logs] = byPrefix('lazutkin-com-logs');

test('both buckets are private, in the account namespace, and outlive the stack', () => {
  assert.equal(Object.keys(buckets).length, 2);
  for (const [id, {Properties, DeletionPolicy, UpdateReplacePolicy}] of Object.entries(buckets)) {
    assert.equal(Properties.BucketNamespace, 'account-regional', id);
    assert.deepEqual(
      Properties.PublicAccessBlockConfiguration,
      {BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true},
      id,
    );
    assert.equal(DeletionPolicy, 'RetainExceptOnCreate', id);
    assert.equal(UpdateReplacePolicy, 'Retain', id);
  }
});

test('the Lambda serves the content bucket and may read nothing else', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {Environment: {Variables: {BUCKET: {Ref: contentId}}}});
  const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((p) => p.Properties.PolicyDocument.Statement);
  const s3Resources = statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:'))).flatMap((s) => [s.Resource].flat());
  assert.deepEqual(s3Resources, [{'Fn::Join': ['', [{'Fn::GetAtt': [contentId, 'Arn']}, '/*']]}]);
});

// Raw logs hold client IPs, so a kept version would outlast the rule that expires them.
test('the raw logs expire after 14 days and keep no versions', () => {
  assert.equal(logs.Properties.VersioningConfiguration, undefined);
  const rules = logs.Properties.LifecycleConfiguration.Rules.map(({Prefix, ExpirationInDays, Status}) => [Prefix, ExpirationInDays, Status]);
  assert.deepEqual(rules, [
    ['cloudfront-v2/', 14, 'Enabled'],
    ['db/history/', 30, 'Enabled'],
  ]);
});

test('log delivery may write its prefix alone, and is made after that permission', () => {
  const [[policyId, policy], ...rest] = Object.entries(template.findResources('AWS::S3::BucketPolicy'));
  assert.equal(rest.length, 0);
  assert.deepEqual(policy.Properties.Bucket, {Ref: logsId});
  const [statement, ...others] = policy.Properties.PolicyDocument.Statement;
  assert.equal(others.length, 0);
  assert.deepEqual(statement.Principal, {Service: 'delivery.logs.amazonaws.com'});
  assert.equal(statement.Action, 's3:PutObject');
  assert.deepEqual(statement.Resource, {'Fn::Join': ['', [{'Fn::GetAtt': [logsId, 'Arn']}, '/cloudfront-v2/*']]});
  assert.deepEqual(statement.Condition.StringEquals['aws:SourceAccount'], {Ref: 'AWS::AccountId'});
  const [delivery] = Object.values(template.findResources('AWS::Logs::Delivery'));
  assert.ok([delivery.DependsOn].flat().includes(policyId));
});
