import * as fs from "fs";
for (let file in ARGV)
    assert(type(json(fs.readfile(file))) == "object", "Invalid JSON: " + file);
