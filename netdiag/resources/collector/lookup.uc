// Measure the existing local lookup, including nslookup startup, on one clock.
// ARGV[1] anchors the live point to the batch's centisecond boot clock.
import * as fs from 'fs';

let cmd = ['nslookup', '-type=' + ARGV[3], '-retry=1', '-timeout=2', ARGV[2], '127.0.0.1'];
let start = clock(true);
let rc = system(cmd, 4000);
let finish = clock(true);
if (!start || !finish || rc == null) exit(1);
let elapsed = (finish[0] - start[0]) * 1000000000 + finish[1] - start[1];
if (elapsed <= 0) exit(1);

// Publish completion only after the child has finished writing its answer.
let line = sprintf('%d %s ns:%d\n', rc < 0 ? 1 : rc, ARGV[1], elapsed);
assert(fs.writefile(ARGV[0] + '.tmp', line) == length(line));
assert(fs.rename(ARGV[0] + '.tmp', ARGV[0]));
