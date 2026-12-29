import {basename} from 'node:path';
// Capture case names and outcomes only. Test diagnostics can include pairing or speech fixtures.
export default async function* results(events) {
  for await (const {type, data} of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details.type === 'suite') continue;
    if (type==='test:fail') process.stderr.write(String(data.details.error?.stack || data.name)+'\n');
    const status = data.skip || data.todo ? 'skip' : type === 'test:pass' ? 'pass' : 'fail';
    yield JSON.stringify({name:data.name, status, file:basename(data.file||''), line:data.line, ms:Math.round(data.details.duration_ms)}) + '\n';
  }
}
