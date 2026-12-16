import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Template} from 'aws-cdk-lib/assertions';
import {AwsWebsiteCdnCdkStack} from '../lib/aws-website-cdn-cdk-stack.mjs';
import {makeApp} from './helpers/cdk-app.mjs';

// Removed with the beforeMove flag, once the final form is live in the new account.

const NAMES = ['www.lazutkin.com', 'lazutkin.com', 'www.lazutkin.org', 'lazutkin.org', 'www.lazutkin.net', 'lazutkin.net'];

const read = (context) => {
  const template = Template.fromStack(new AwsWebsiteCdnCdkStack(makeApp(context), 'Test'));
  const only = (type) => {
    const found = Object.values(template.findResources(type));
    assert.equal(found.length, 1, type);
    return found[0].Properties;
  };
  const source = only('AWS::CloudFront::Function').FunctionCode.replace("import cf from 'cloudfront';", '');
  return {
    aliases: only('AWS::CloudFront::Distribution').DistributionConfig.Aliases,
    reserved: only('AWS::Lambda::Function').ReservedConcurrentExecutions,
    handler: new Function('cf', `${source}\nreturn handler;`)({logCustomData: () => {}}),
  };
};

const ask = (handler, host) => handler({request: {uri: '/blog', querystring: {}, headers: host ? {host: {value: host}} : {}}});

test('the default form holds the six names, reserves 100, and serves the canonical host alone', () => {
  const {aliases, reserved, handler} = read();
  assert.deepEqual(aliases, NAMES);
  assert.equal(reserved, 100);
  assert.equal(ask(handler, 'www.lazutkin.com').uri, '/blog');
  assert.equal(ask(handler, 'd111111abcdef8.cloudfront.net').statusCode, 301);
});

test('before the move, the stack holds no name and reserves nothing', () => {
  const {aliases, reserved} = read({beforeMove: 'true'});
  assert.equal(aliases, undefined);
  assert.equal(reserved, undefined);
});

// The names move one at a time while this form is live, so it must serve www and redirect the rest.
test('before the move, the distribution also answers on its own hostname', () => {
  const {handler} = read({beforeMove: 'true'});
  assert.equal(ask(handler, 'd111111abcdef8.cloudfront.net').uri, '/blog');
  assert.equal(ask(handler, 'www.lazutkin.com').uri, '/blog');
  for (const host of [...NAMES.filter((name) => name !== 'www.lazutkin.com'), undefined, 'cloudfront.net.example.com']) {
    assert.equal(ask(handler, host).statusCode, 301, String(host));
  }
});
