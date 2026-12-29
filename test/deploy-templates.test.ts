// The deploy templates in deploy/ put an endpoint on the internet that takes the
// MCP bearer token on every request. These checks fail if a template would let
// that token travel over plain HTTP, or would put the signing key in a plain
// container variable where a secret store is available.
import {readFileSync} from 'node:fs';
import {parseDocument, type Tags} from 'yaml';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const read = (name: string) => readFileSync(new URL(`../deploy/${name}`, import.meta.url), 'utf8');

// --- AWS CloudFormation ---
// CloudFormation's short-form functions (!Ref, !Sub, !GetAtt) are YAML tags.
// Each becomes {fn: value}, so a reference is still checkable by name.
const cfnTags: Tags = ['Ref', 'Sub', 'GetAtt', 'Join', 'Select', 'Split', 'If', 'Equals', 'Not', 'And', 'Or',
  'FindInMap', 'GetAZs', 'ImportValue', 'Base64', 'Cidr'].flatMap((fn) => (['scalar', 'seq', 'map'] as const).map((nodeClass) => ({
  tag: `!${fn}`,
  collection: nodeClass === 'scalar' ? undefined : nodeClass,
  resolve: (v: unknown) => ({[fn]: v instanceof Object && 'toJSON' in v ? (v as {toJSON(): unknown}).toJSON() : v}),
}))) as Tags;
const doc = parseDocument(read('aws-cloudformation.yaml'), {customTags: cfnTags});
check('aws-cloudformation.yaml parses as YAML with no errors', doc.errors.length === 0, doc.errors.map((e) => e.message).join('; '));
type Res = {Type: string; Properties: Record<string, any>};
type Param = {Default?: unknown; AllowedPattern?: string; ConstraintDescription?: string};
const cfn = doc.toJS() as {Parameters: Record<string, Param>; Resources: Record<string, Res>};
const resources = Object.values(cfn.Resources ?? {});
const listeners = resources.filter((r) => r.Type === 'AWS::ElasticLoadBalancingV2::Listener');
const forwards = (l: Res) => (l.Properties.DefaultActions ?? []).some((a: {Type?: string}) => a.Type === 'forward');

check('AWS: at least one listener forwards to the target group', listeners.some(forwards));
check('AWS: every listener that forwards is HTTPS on 443',
  listeners.filter(forwards).every((l) => l.Properties.Protocol === 'HTTPS' && Number(l.Properties.Port) === 443),
  JSON.stringify(listeners.filter(forwards).map((l) => [l.Properties.Protocol, l.Properties.Port])));
check('AWS: every HTTPS listener uses the AcmCertificateArn parameter and a TLS 1.2+ policy',
  listeners.filter((l) => l.Properties.Protocol === 'HTTPS').every((l) =>
    l.Properties.Certificates?.[0]?.CertificateArn?.Ref === 'AcmCertificateArn'
    && l.Properties.SslPolicy === 'ELBSecurityPolicy-TLS13-1-2-2021-06'));
check('AWS: AcmCertificateArn is a stack parameter', 'AcmCertificateArn' in (cfn.Parameters ?? {}));
check('AWS: every plain-HTTP listener only redirects to HTTPS 443',
  listeners.filter((l) => l.Properties.Protocol === 'HTTP').every((l) =>
    (l.Properties.DefaultActions ?? []).every((a: {Type?: string; RedirectConfig?: {Protocol?: string; Port?: string}}) =>
      a.Type === 'redirect' && a.RedirectConfig?.Protocol === 'HTTPS' && String(a.RedirectConfig?.Port) === '443')));
// Ingress rules can sit inline on a SecurityGroup or be separate
// SecurityGroupIngress resources, and the internet is 0.0.0.0/0 or ::/0.
type Ingress = {FromPort?: number; ToPort?: number; CidrIp?: string; CidrIpv6?: string};
const internetIngress = (rs: Res[]) => [
  ...rs.filter((r) => r.Type === 'AWS::EC2::SecurityGroup').flatMap((r) => (r.Properties.SecurityGroupIngress ?? []) as Ingress[]),
  ...rs.filter((r) => r.Type === 'AWS::EC2::SecurityGroupIngress').map((r) => r.Properties as Ingress),
].filter((i) => i.CidrIp === '0.0.0.0/0' || i.CidrIpv6 === '::/0');
const only443 = (rs: Res[]) => {
  const open = internetIngress(rs);
  return open.length > 0 && open.every((i) => Number(i.FromPort) === 443 && Number(i.ToPort) === 443);
};
check('AWS: the only port open to the internet is 443', only443(resources), JSON.stringify(internetIngress(resources)));
check('AWS: the ingress check catches a separate SecurityGroupIngress open on 80 to ::/0',
  !only443([...resources, {Type: 'AWS::EC2::SecurityGroupIngress', Properties: {IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIpv6: '::/0'}}]));
check('AWS: the ingress check catches an inline rule open on 80 to 0.0.0.0/0',
  !only443([...resources, {Type: 'AWS::EC2::SecurityGroup', Properties: {SecurityGroupIngress: [{IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0'}]}}]));
const container = resources.find((r) => r.Type === 'AWS::ECS::TaskDefinition')?.Properties.ContainerDefinitions?.[0];
check('AWS: the key and the token come from Secrets, never Environment',
  ['VARNIR_PRIVATE_KEY', 'VARNIR_MCP_HTTP_TOKEN'].every((n) =>
    (container?.Secrets ?? []).some((s: {Name: string}) => s.Name === n)
    && !(container?.Environment ?? []).some((e: {Name: string}) => e.Name === n)));
// The container receives the signing key, and Varnir publishes no image: the
// user must name one they built, by digest.
const image = cfn.Parameters?.ContainerImage;
const accepts = (v: string) => new RegExp(image?.AllowedPattern ?? '').test(v);
const digest = `sha256:${'0a'.repeat(32)}`;
check('AWS: ContainerImage has no default', !!image && !('Default' in image));
check('AWS: ContainerImage accepts an image by digest', accepts(`123456789012.dkr.ecr.eu-west-2.amazonaws.com/agent@${digest}`));
check('AWS: ContainerImage refuses an empty value, a bare tag and a short digest',
  !accepts('') && !accepts('docker.io/someone/agent-server:0.4.0') && !accepts('ghcr.io/me/agent@sha256:0a0a') && !accepts(`@${digest}`));
check('AWS: a refused image gets a message that says what to give', /is required.*you built/s.test(image?.ConstraintDescription ?? ''));
check('AWS: the task runs the ContainerImage parameter', container?.Image?.Ref === 'ContainerImage', JSON.stringify(container?.Image));
const outputs = JSON.stringify((doc.toJS() as {Outputs?: unknown}).Outputs ?? {});
check('AWS: no output advertises an http:// URL', !outputs.includes('http://'), outputs);

// --- Azure Container Apps ---
const azure = JSON.parse(read('azuredeploy.json')) as {
  parameters: Record<string, {defaultValue?: unknown; minLength?: number; metadata?: {description?: string}}>;
  resources: {type: string; properties: any}[];
};
const azImage = azure.parameters.containerImage;
check('Azure: containerImage has no default and refuses an empty value', !!azImage && !('defaultValue' in azImage) && (azImage.minLength ?? 0) >= 1);
check('Azure: containerImage says it is required and must be your own image', /^Required\. The image you built/.test(azImage?.metadata?.description ?? ''));
const app = azure.resources.find((r) => r.type === 'Microsoft.App/containerApps');
check('Azure: ingress refuses plain HTTP (allowInsecure false)', app?.properties.configuration.ingress.allowInsecure === false);
check('Azure: the app runs the containerImage parameter', app?.properties.template.containers[0].image === "[parameters('containerImage')]");
const azEnv = app?.properties.template.containers[0].env as {name: string; value?: string; secretRef?: string}[];
check('Azure: the key and the token are secretRefs, never plain values',
  ['VARNIR_PRIVATE_KEY', 'VARNIR_MCP_HTTP_TOKEN'].every((n) => {
    const e = azEnv.find((x) => x.name === n);
    return !!e?.secretRef && e.value === undefined;
  }));

// --- Cloud Run Button ---
// app.json has no Secret Manager form, so the button can only set a plain
// variable; the README must say so and give the --set-secrets route.
const appJson = JSON.parse(read('app.json')) as {env: Record<string, {description: string}>};
check('Cloud Run: the key description points to the Secret Manager route',
  /Secret Manager/.test(appJson.env.VARNIR_PRIVATE_KEY?.description ?? ''));
check('Cloud Run: deploy/README.md documents --set-secrets for the key',
  /--set-secrets VARNIR_PRIVATE_KEY=/.test(read('README.md')));

// --- Dockerfile ---
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const lastUser = dockerfile.filter((l) => /^USER\s/i.test(l)).pop();
const userAt = dockerfile.lastIndexOf(lastUser ?? '\0');
const cmdAt = dockerfile.findIndex((l) => /^(CMD|ENTRYPOINT)\s/i.test(l));
check('Dockerfile: the last USER before CMD is a non-root user',
  !!lastUser && !/^USER\s+(root|0)(:|\s|$)/i.test(lastUser) && userAt >= 0 && userAt < cmdAt, lastUser ?? 'no USER line');

if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nall deploy-template checks passed');
