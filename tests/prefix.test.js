// The copy's backend is named from one prefix; the submitted backend ("mieruka") is never a deploy target.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolvePrefix, PREFIX_PATTERN } from '../infra/prefix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const TEMPLATES = ['infra/foundation.yaml', 'infra/compute.yaml', 'infra/api.yaml'];

describe('backend prefix', () => {
  test('defaults to mieruka-online and refuses the frozen backend', () => {
    expect(resolvePrefix(undefined)).toBe('mieruka-online');
    expect(resolvePrefix('')).toBe('mieruka-online');
    expect(resolvePrefix('mieruka-online-test')).toBe('mieruka-online-test');
    for (const bad of ['mieruka', 'mieruka-', 'Mieruka-online', 'mieruka-online_x', 'other']) expect(() => resolvePrefix(bad)).toThrow(/refused/);
  });

  test('every template has the same Prefix parameter, and none names a resource, export or tag of the frozen backend', () => {
    for (const f of TEMPLATES) {
      const t = read(f);
      expect(t).toContain("  Prefix:\n    Type: String\n    Default: mieruka-online\n    AllowedPattern: '^mieruka-online(-[a-z0-9]+)?$'\n");
      expect(t).toContain(`AllowedPattern: '${PREFIX_PATTERN.source}'`);   // the scripts and the templates agree
      expect(t).not.toMatch(/!ImportValue mieruka-|Name: mieruka-[A-Za-z]|Value: mieruka\b|Name: mieruka-|alias\/mieruka|'mieruka'|Project': mieruka|Project\$mieruka|\/mieruka-jobs/);
    }
  });

  test('the runner-box Lambdas filter boxes by their own Project tag', () => {
    const t = read('infra/compute.yaml');
    expect(t.match(/PROJECT: !Ref Prefix/g)).toHaveLength(2);
    expect(t.match(/Values: \[process\.env\.PROJECT\]/g)).toHaveLength(2);
  });

  test('the deploy and image scripts take their stack names, tags and secrets directory from the prefix', () => {
    for (const f of ['infra/deploy-api.mjs', 'infra/build-image.mjs']) {
      const t = read(f);
      expect(t).toMatch(/from '\.\/prefix\.mjs'/);
      expect(t).not.toMatch(/'--stack-name', 'mieruka|Project=mieruka'|Value=mieruka[},]|'\.mieruka'/);
    }
  });
});
