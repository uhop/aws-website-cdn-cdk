import * as cdk from 'aws-cdk-lib';
import * as route53 from 'aws-cdk-lib/aws-route53';

export class DnsStack extends cdk.Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    // DNS hardening (2026-08-09). The zones are console-created; these records are the
    // stack's first DNS resources — new names only, nothing already in the zones.
    const zones = {
      com: route53.HostedZone.fromHostedZoneAttributes(this, 'zone-com', {
        hostedZoneId: 'Z05488271JEDVL69AQCTB',
        zoneName: 'lazutkin.com',
      }),
      org: route53.HostedZone.fromHostedZoneAttributes(this, 'zone-org', {
        hostedZoneId: 'Z015963524IXVK1ORRVDI',
        zoneName: 'lazutkin.org',
      }),
      net: route53.HostedZone.fromHostedZoneAttributes(this, 'zone-net', {
        hostedZoneId: 'Z0775713UXD3R8FNHR89',
        zoneName: 'lazutkin.net',
      }),
    };

    // .org/.net never handle mail — null MX (RFC 7505) + SPF fail-all + DMARC reject,
    // mirroring apodictum.com.
    for (const tld of ['org', 'net']) {
      new route53.MxRecord(this, `mx-null-${tld}`, {
        zone: zones[tld],
        values: [{priority: 0, hostName: '.'}],
      });
      new route53.TxtRecord(this, `spf-${tld}`, {zone: zones[tld], values: ['v=spf1 -all']});
      new route53.TxtRecord(this, `dmarc-${tld}`, {
        zone: zones[tld],
        recordName: '_dmarc',
        values: ['v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s'],
      });
    }
    // .com does send (forwardemail SPF include) — monitor first, tighten after clean reports.
    new route53.TxtRecord(this, 'dmarc-com', {
      zone: zones.com,
      recordName: '_dmarc',
      values: ['v=DMARC1; p=none; rua=mailto:eugene.lazutkin@gmail.com'],
    });

    // DNSSEC for .org/.net, reusing the .com KSK's KMS key (Route 53 KSKs must be us-east-1).
    // The registry DS half is a Route 53 Domains call, run manually after deploy.
    for (const tld of ['org', 'net']) {
      const ksk = new route53.CfnKeySigningKey(this, `ksk-${tld}`, {
        hostedZoneId: zones[tld].hostedZoneId,
        keyManagementServiceArn: `arn:aws:kms:us-east-1:${this.account}:key/df395a7a-8b19-44c6-8f28-e734cf299003`,
        name: `lazutkin_${tld}_ksk`,
        status: 'ACTIVE',
      });
      const dnssec = new route53.CfnDNSSEC(this, `dnssec-${tld}`, {hostedZoneId: zones[tld].hostedZoneId});
      dnssec.addResourceDependency(ksk);
    }
  }
}
