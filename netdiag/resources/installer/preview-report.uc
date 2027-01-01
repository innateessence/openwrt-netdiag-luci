import * as fs from "fs";
let s=json(fs.readfile(ARGV[0]));
assert(s.schema==1 && s.host=="@ND_HOST@" && s.ts && s.sample.ports["@ND_WAN@"] && s.sample.ports["@ND_LAN@"] && s.sample.probes.ap && s.active && s.events,"Unsupported report");
let d=gmtime(s.ts), f=sprintf("%04d-%02d-%02d.jsonl",d.year,d.mon,d.mday);
assert(fs.writefile(ARGV[1]+"/"+f,sprintf("%J\n",s.sample)));
if (time()-s.ts>180) print("WARNING: Current sample is older than three minutes. Check the collector.\n");
