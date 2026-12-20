import { readFileSync } from 'node:fs';
if (readFileSync('answer.txt','utf8').trim() !== '42') process.exitCode = 1;
