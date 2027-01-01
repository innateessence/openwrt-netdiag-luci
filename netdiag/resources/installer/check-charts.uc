import * as fs from "fs";
for (let name in ["day","week","month"]) {
    let r=json(fs.readfile(ARGV[0]+"/"+name+".json"));
    assert(r.version==2 && type(r.rows)=="array" && r.at>=time()-180,"Missing or stale chart output");
    printf("%s: %d populated chart intervals\n",name,length(r.rows));
}
