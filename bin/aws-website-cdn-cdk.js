#!/home/linuxbrew/.linuxbrew/opt/node/bin/node

const cdk = require('aws-cdk-lib');
const {AwsWebsiteCdnCdkStack} = require('../lib/aws-website-cdn-cdk-stack.mjs');
const {DnsStack} = require('../lib/dns-stack.mjs');

const app = new cdk.App();

// Each id is a live stack's name: another id would make a second stack.
const {distribution} = new AwsWebsiteCdnCdkStack(app, 'LazutkinCdn', {});
// The zones would survive a destroy, and every record in them would not.
new DnsStack(app, 'LazutkinDns', {distribution, terminationProtection: true});
