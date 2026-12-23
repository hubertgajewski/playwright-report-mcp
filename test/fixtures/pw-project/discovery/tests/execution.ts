import { writeFileSync } from 'fs';
import { join } from 'path';

/** Test body that leaves a marker, so tests can prove that discovery ran nothing. */
export function recordExecution() {
  writeFileSync(join(__dirname, '..', 'executed.marker'), '');
}
