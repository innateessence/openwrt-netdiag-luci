import * as fs from "fs";
let dir=fs.lstat(ARGV[0]);
assert(dir.type=="directory" && dir.mode==448 && dir.uid==0);
