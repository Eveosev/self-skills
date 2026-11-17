// 测试用的假 bigproj 脚本：记下调用参数，返回成功。
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_BIGPROJ_LOG) appendFileSync(process.env.FAKE_BIGPROJ_LOG, JSON.stringify(args) + "\n");
const isNew = args[0] === "task" && args[1] === "upsert" && !args.includes("--record");
console.log(JSON.stringify({ ok: true, command: "task", record: isNew ? "recNEW" : args[args.indexOf("--record") + 1] }));
