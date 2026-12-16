import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Template} from 'aws-cdk-lib/assertions';
import {AwsWebsiteCdnCdkStack} from '../lib/aws-website-cdn-cdk-stack.mjs';
import {DnsStack} from '../lib/dns-stack.mjs';
import {makeApp} from './helpers/cdk-app.mjs';

const synthesize = (distributionConfig) => {
  const app = makeApp();
  const cdn = new AwsWebsiteCdnCdkStack(app, 'Cdn');
  Object.assign(cdn.distribution.distributionConfig, distributionConfig);
  const dns = new DnsStack(app, 'Dns', {distribution: cdn.distribution});
  return {cdn: Template.fromStack(cdn), dns: Template.fromStack(dns)};
};

const resources = (template, type) => Object.entries(template.findResources(type));

test('the zones, the key, and the signing outlive the stack', () => {
  const {dns} = synthesize();
  for (const type of ['AWS::Route53::HostedZone', 'AWS::KMS::Key', 'AWS::Route53::KeySigningKey', 'AWS::Route53::DNSSEC']) {
    const found = resources(dns, type);
    assert.ok(found.length, type);
    for (const [id, {DeletionPolicy, UpdateReplacePolicy}] of found) {
      assert.deepEqual({DeletionPolicy, UpdateReplacePolicy}, {DeletionPolicy: 'RetainExceptOnCreate', UpdateReplacePolicy: 'Retain'}, id);
    }
  }
});

test('every zone is signed, after its signing key is active', () => {
  const {dns} = synthesize();
  const keys = resources(dns, 'AWS::Route53::KeySigningKey');
  const signings = resources(dns, 'AWS::Route53::DNSSEC');
  for (const [zone] of resources(dns, 'AWS::Route53::HostedZone')) {
    const ofZone = ([, {Properties}]) => Properties.HostedZoneId.Ref === zone;
    const [keyId, key] = keys.find(ofZone);
    assert.equal(key.Properties.Status, 'ACTIVE');
    assert.ok(signings.find(ofZone)[1].DependsOn?.includes(keyId), zone);
  }
});

test('the key goes on signing a zone that left the code', () => {
  const {dns} = synthesize();
  const [[, key]] = resources(dns, 'AWS::KMS::Key');
  const sign = key.Properties.KeyPolicy.Statement.filter(({Action}) => Action.includes('kms:Sign'));
  assert.deepEqual(
    sign.map(({Condition}) => Condition.ArnLike),
    [{'aws:SourceArn': 'arn:aws:route53:::hostedzone/*'}],
  );
});

test('a served name without its address records fails synth', () => {
  assert.throws(
    () => synthesize({aliases: ['www.lazutkin.com', 'lazutkin.example']}),
    /lazutkin\.example has no A record[^]*lazutkin\.example has no AAAA record/,
  );
});
