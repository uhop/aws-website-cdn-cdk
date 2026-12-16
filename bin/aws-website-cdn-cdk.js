#!/home/linuxbrew/.linuxbrew/opt/node/bin/node

const cdk = require('aws-cdk-lib');
const {AwsWebsiteCdnCdkStack} = require('../lib/aws-website-cdn-cdk-stack.mjs');
const {DnsStack} = require('../lib/dns-stack.mjs');

const app = new cdk.App();

// Never AwsWebsiteCdnCdkStack: that stack, in the old account, owns live DNS records and DNSSEC
// that a deploy of this code would delete.
const {distribution} = new AwsWebsiteCdnCdkStack(app, 'LazutkinCdn', {});
// The zones would survive a destroy, and every record in them would not.
new DnsStack(app, 'LazutkinDns', {distribution, terminationProtection: true});
