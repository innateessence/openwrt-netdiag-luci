import * as fs from "fs";
let r=json(fs.readfile(ARGV[0])), s=r.sample;
assert(r.schema==1 && r.host=="@ND_HOST@" && length(s.ports)==length(@ND_PORTS@) && s.dns.example.elapsed_ms!=null, "Incomplete sample");
assert(s.system.disk_free_mib!=null, "No storage reading");
assert(s.probes.ap.sent || s.probes.cf.sent || s.probes.google.sent, "No ICMP probes sent. Check ping and interface binding.");
