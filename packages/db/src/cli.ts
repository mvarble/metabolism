import { migrate } from './migrate.js';
import { seedNutrients } from './seed.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}
const cmd = process.argv[2] ?? 'migrate';
if (cmd === 'migrate') {
  const applied = await migrate(url, (m) => console.log(m));
  const n = await seedNutrients(url);
  console.log(`migrations applied: ${applied.length}; nutrients seeded: ${n}`);
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(2);
}
