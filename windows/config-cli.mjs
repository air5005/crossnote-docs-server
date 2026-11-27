import { stdin } from 'node:process';
import { text } from 'node:stream/consumers';
import { loadConfig, writeConfig } from '../src/config.mjs';

const [command, file] = process.argv.slice(2);
try {
  if (command === 'read' && file) {
    console.log(JSON.stringify(await loadConfig(file)));
  } else if (command === 'write' && file) {
    await writeConfig(file, JSON.parse((await text(stdin)).trim()));
  } else {
    throw new Error('Expected read or write and a configuration path');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
