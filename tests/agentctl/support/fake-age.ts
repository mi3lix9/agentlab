// A stand-in for the `age` program (run by bun from the wrapper fakeAge() puts on PATH): `age -r <recipient> [-o out]
// [in]` writes a header naming the recipient and then the input as it is, `age -d -i <identity file> [-o out] [in]`
// opens it only with an identity file that names the same recipient. It encrypts nothing: a test reads the header.
import { readFileSync, writeFileSync } from 'node:fs';

const HEADER = 'fake-age-v1 ';
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const out = flag('-o');
const given = args.find((a, i) => !a.startsWith('-') && !['-o', '-r', '-i'].includes(args[i - 1] ?? ''));
const input = given ? readFileSync(given) : Buffer.from(await Bun.stdin.arrayBuffer());
const write = (data: Buffer): void => {
  if (out) writeFileSync(out, data);
  else process.stdout.write(data);
};

if (args.includes('-d')) {
  const end = input.indexOf('\n');
  const header = input.subarray(0, end).toString();
  const identity = readFileSync(flag('-i') ?? '', 'utf8').trim();
  if (!header.startsWith(HEADER) || identity !== `fake-identity-for ${header.slice(HEADER.length)}`) {
    process.stderr.write('age: error: no identity matched any of the file’s recipients\n');
    process.exit(1);
  }
  write(input.subarray(end + 1));
} else {
  write(Buffer.concat([Buffer.from(`${HEADER}${flag('-r') ?? ''}\n`), input]));
}
