import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import {CloudFrontTarget} from 'aws-cdk-lib/aws-route53-targets';

const TTL = cdk.Duration.minutes(5);

// The whole DNS of the three domains. The registrations, with the DS records that make DNSSEC
// count, are outside: never replace a zone or its signing key while the registry holds its DS.
export class DnsStack extends cdk.Stack {
  constructor(scope, id, {distribution, ...props}) {
    super(scope, id, props);

    // A signed domain whose zone, key, or signing goes is dark for every validating resolver,
    // so they outlive the code; a failed first deploy still takes them with it.
    const kept = cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE;

    const key = new kms.Key(this, 'dnssec-key', {
      description: 'DNSSEC of lazutkin.com, lazutkin.org, and lazutkin.net',
      keySpec: kms.KeySpec.ECC_NIST_P256,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      removalPolicy: kept,
    });
    // Any zone of the account, not HostedZone.enableDnssec's grant per zone: a zone that left
    // the code would lose its grant, and its signatures with it.
    const dnssecService = new iam.ServicePrincipal('dnssec-route53.amazonaws.com');
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [dnssecService],
        actions: ['kms:DescribeKey', 'kms:GetPublicKey', 'kms:Sign'],
        resources: ['*'],
        conditions: {
          StringEquals: {'aws:SourceAccount': this.account},
          ArnLike: {'aws:SourceArn': 'arn:aws:route53:::hostedzone/*'},
        },
      }),
    );
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [dnssecService],
        actions: ['kms:CreateGrant'],
        resources: ['*'],
        conditions: {Bool: {'kms:GrantIsForAWSResource': true}},
      }),
    );

    const target = route53.RecordTarget.fromAlias({
      bind: () => ({dnsName: distribution.attrDomainName, hostedZoneId: CloudFrontTarget.getHostedZoneId(this)}),
    });

    // Fails synth, so a deploy stops here: a domain out of the code loses its records, and the
    // zone that stays isn't taken back by adding it again, which makes a zone with other nameservers.
    this.node.addValidation({
      validate: () => {
        const records = this.node.findAll().filter((node) => node instanceof route53.CfnRecordSet && node.aliasTarget);
        const held = new Set(records.map(({name, type}) => `${name} ${type}`));
        return distribution.distributionConfig.aliases.flatMap((name) =>
          ['A', 'AAAA'].filter((type) => !held.has(`${name}. ${type}`)).map((type) => `${name} has no ${type} record, and the distribution serves it.`),
        );
      },
    });

    const makeZone = (tld) => {
      const zone = new route53.PublicHostedZone(this, `zone-${tld}`, {zoneName: `lazutkin.${tld}`});
      const ksk = new route53.CfnKeySigningKey(this, `ksk-${tld}`, {
        hostedZoneId: zone.hostedZoneId,
        keyManagementServiceArn: key.keyArn,
        name: `lazutkin_${tld}_ksk`,
        status: 'ACTIVE',
      });
      const dnssec = new route53.CfnDNSSEC(this, `dnssec-${tld}`, {hostedZoneId: zone.hostedZoneId});
      dnssec.addResourceDependency(ksk);
      for (const resource of [zone, ksk, dnssec]) resource.applyRemovalPolicy(kept);

      new route53.ARecord(this, `a-${tld}`, {zone, target});
      new route53.AaaaRecord(this, `aaaa-${tld}`, {zone, target});
      new route53.ARecord(this, `a-www-${tld}`, {zone, recordName: 'www', target});
      new route53.AaaaRecord(this, `aaaa-www-${tld}`, {zone, recordName: 'www', target});
      return zone;
    };
    const [com, org, net] = ['com', 'org', 'net'].map(makeZone);

    // ACM reads these at each renewal of the certificate in SSM /blog/cert-arn.
    const certificateProofs = [
      ['com', com, '_56c0a634023185a53a5fc20951611a00', '_ca1d0c62a9b432c620424aff0c35cbe2'],
      ['org', org, '_fd4900f89a732e7bb380667c05429a65', '_248aebdfcfd8878ef5cadb089c28c857'],
      ['net', net, '_8e3a73b376d744db8ce77d2cdc853c5b', '_f5afafcf1b79cd8d852d7360f3d5bec9'],
    ];
    for (const [tld, zone, recordName, token] of certificateProofs) {
      new route53.CnameRecord(this, `certificate-${tld}`, {zone, recordName, domainName: `${token}.wzccmgtwzk.acm-validations.aws.`, ttl: TTL});
    }

    const iodef = {flag: 0, tag: route53.CaaTag.IODEF, value: 'mailto:eugene.lazutkin@gmail.com'};
    const amazonOnly = [
      {flag: 0, tag: route53.CaaTag.ISSUE, value: 'amazon.com'},
      {flag: 0, tag: route53.CaaTag.ISSUEWILD, value: 'amazon.com'},
    ];
    // Let's Encrypt is for christi, hosted by Cargo: a CNAME can't carry a CAA record of its own.
    new route53.CaaRecord(this, 'caa-com', {
      zone: com,
      values: [...amazonOnly, {flag: 0, tag: route53.CaaTag.ISSUE, value: 'letsencrypt.org'}, iodef],
      ttl: TTL,
    });
    new route53.CnameRecord(this, 'christi', {zone: com, recordName: 'christi', domainName: 'subdomain.cargocollective.com.', ttl: TTL});

    // .com's mail is forwarded by ForwardEmail, which reads forward-email= below.
    new route53.MxRecord(this, 'mx-com', {
      zone: com,
      values: [
        {priority: 0, hostName: 'mx1.forwardemail.net.'},
        {priority: 0, hostName: 'mx2.forwardemail.net.'},
      ],
      ttl: TTL,
    });
    new route53.TxtRecord(this, 'txt-com', {
      zone: com,
      values: [
        'forward-email=eugene.lazutkin@gmail.com',
        'v=spf1 include:spf.forwardemail.net -all',
        'google-site-verification=TWQKSzY_KdiUZbLrKjdB_0d2qB01nXmC3knIBWZ7tKw',
        'brave-ledger-verification=1ee47794b19d3b1a54b6834850bb1738755b0b02192171a11d7a5fb83cd6b515',
      ],
      ttl: TTL,
    });
    // It does send, so DMARC monitors first and tightens after clean reports.
    new route53.TxtRecord(this, 'dmarc-com', {
      zone: com,
      recordName: '_dmarc',
      values: ['v=DMARC1; p=none; rua=mailto:eugene.lazutkin@gmail.com'],
    });
    // The Bluesky handle @lazutkin.com.
    new route53.TxtRecord(this, 'atproto', {
      zone: com,
      recordName: '_atproto',
      values: ['did=did:plc:uu3bqic776yvbvik2bl4eu46'],
      ttl: TTL,
    });

    // .org/.net never handle mail — null MX (RFC 7505) + SPF fail-all + DMARC reject,
    // mirroring apodictum.com.
    for (const [tld, zone] of [
      ['org', org],
      ['net', net],
    ]) {
      new route53.CaaRecord(this, `caa-${tld}`, {zone, values: [...amazonOnly, iodef], ttl: TTL});
      new route53.MxRecord(this, `mx-null-${tld}`, {zone, values: [{priority: 0, hostName: '.'}]});
      new route53.TxtRecord(this, `spf-${tld}`, {zone, values: ['v=spf1 -all']});
      new route53.TxtRecord(this, `dmarc-${tld}`, {
        zone,
        recordName: '_dmarc',
        values: ['v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s'],
      });
    }
  }
}
