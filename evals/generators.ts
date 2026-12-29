/**
 * Deterministic synthetic fixture generators for long-context eval tasks.
 * Produces reproducible plain UTF-8 text documents strictly larger than
 * mini-buddy's `DEFAULT_FOLD_THRESHOLD_CHARS` (4,000 chars) without bloating YAML files
 * or changing any product thresholds.
 *
 * All content is 100% synthetic Chinese personal-affairs material with zero spoilers
 * and zero pre-computed totals where arithmetic verification is tested.
 */

export interface ReadFileGeneratorSpec {
	kind:
		| "purifier_log"
		| "hvac_log"
		| "boiler_log"
		| "renovation_diary"
		| "tile_catalog"
		| "electric_layout"
		| "swim_rules"
		| "locker_policy"
		| "water_quality_archive"
		| "moving_quote"
		| "furniture_offset"
		| "building_access";
	seed?: number;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function dateAfter(baseIso: string, days: number): string {
	const d = new Date(Date.parse(baseIso) + days * 86_400_000);
	return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function generateSyntheticReadFile(spec: ReadFileGeneratorSpec): string {
	const rand = mulberry32(spec.seed ?? 20270215);
	const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];

	switch (spec.kind) {
		case "purifier_log": {
			const lines: string[] = [
				"# 家庭净水器年度维保日志（2026-03 至 2027-02）",
				"设备安装点位：厨房水槽下方橱柜左侧（饮用直出水口与洗菜支路分离）。",
				"[2026-03-01] 首次安装验收通过。维保合同编号：HW-2026-0314；年度维保费用：680 元/年；服务热线仅工作日 09:00-18:00 接听，非紧急问题次日回访。",
			];
			const notes = [
				"检查快接管接头无渗漏，垫圈弹性良好，柜底干燥无水渍。",
				"清洗接水盘并擦拭外壳，确认电源适配器散热正常，指示灯恒亮绿色。",
				"测得制水噪音在厨房门关闭状态下低于 44 dB，水流平稳无气锤声。",
				"排水电磁阀启闭测试两次均顺畅，废水比维持在标称区间内。",
				"检查防漏报警器电池电压正常，感应探头已重新贴合橱柜底面。",
				"记录前置滤瓶外观无裂纹，卡扣锁紧到位，未发现压差报警记录。",
			];
			for (let i = 1; i <= 54; i++) {
				const day = dateAfter("2026-03-01T00:00:00Z", i * 6);
				const tdsIn = 165 + Math.floor(rand() * 55);
				const tdsOut = 11 + Math.floor(rand() * 8);
				const pressure = (0.21 + rand() * 0.08).toFixed(2);
				const flow = (1.32 + rand() * 0.25).toFixed(2);
				const extra =
					i === 24
						? " 更换 PP 棉耗材（巡检工单号 WO-9012，属于质保期免费耗材更换项目）。"
						: i === 42
							? " 年度例行回访确认机身完好（巡检工单号 WO-9488，仅记录外观与管路状态）。"
							: "";
				lines.push(
					`[${day}] 常规巡检：TDS 进水 ${tdsIn} mg/L，出水 ${tdsOut} mg/L，进水压力 ${pressure} MPa，纯水流速 ${flow} L/min。${pick(notes)}${extra}`,
				);
			}
			lines.push("[2027-02-12] 月度水压与滤芯余量例行归档，活性炭余量 40%，无新增维修单。");
			return `${lines.join("\n")}\n`;
		}

		case "hvac_log": {
			const lines: string[] = ["# 中央空调与新风系统季度保养记录（2026 年度）"];
			const zones = ["客厅主机", "主卧内机", "次卧内机", "书房内机", "餐厅风口"];
			const checks = [
				"翅片灰尘轻度附着，已完成低压毛刷除尘与冷凝水盘疏通。",
				"回风滤网清洗晾干装回，传感器阻值核验处于正常误差区间。",
				"出风温差实测稳定，运行电流未见尖峰波动，外机减震脚垫紧固。",
				"风阀执行器开合行程校准通过，夜间静音档风噪符合居家要求。",
			];
			for (let i = 0; i < 62; i++) {
				const day = dateAfter("2026-01-10T00:00:00Z", i * 6);
				lines.push(
					`[${day}] ${pick(zones)}（内部台账 AC-${4100 + i}）：风速 ${(2.1 + rand() * 1.4).toFixed(1)} m/s，室内湿度 ${40 + Math.floor(rand() * 22)}%。${pick(checks)}`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "boiler_log": {
			const lines: string[] = ["# 家用燃气壁挂炉安全年检日志（2026 年度）"];
			const items = [
				"烟道密封圈检查完好，室外防风帽固定牢固，无倒灌迹象。",
				"采暖补水阀试压正常，膨胀水箱预充气压力达标，压力表指针稳定。",
				"板换结垢检测正常，生活热水启停响应迅速，水温波动控制在 1 度以内。",
				"燃气比例阀与点火电极清洁完毕，火焰感应信号强度良好。",
			];
			for (let i = 0; i < 62; i++) {
				const day = dateAfter("2026-01-05T00:00:00Z", i * 6);
				lines.push(
					`[${day}] 巡检批次 BL-${5200 + i}：系统水压 ${(1.15 + rand() * 0.35).toFixed(2)} bar，排烟温度 ${58 + Math.floor(rand() * 18)}℃。${pick(items)}`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "renovation_diary": {
			const lines: string[] = [
				"# 旧房翻新施工周记（2027-01 至 2027-02）",
				"项目对象：三室两厅自住老房翻新，包含水电、防水、瓦工、木作、油漆五个主阶段。",
				"第 1 周（2027-01-04）：水电交底完成。初步选定客厅瓷砖为“浅灰哑光砖”，暂定最终验收日期 2027-03-10。强电箱回路重新贴标，厨房预留洗碗机与小厨宝独立插座。",
			];
			const details = [
				"施工队每日 17:30 完成建筑垃圾袋装并清理楼道电梯口浮灰，物业巡查无扣分。",
				"材料到场核对批次与包装完整性，剩余辅料整齐码放于阳台干燥区并覆盖防尘膜。",
				"现场复测水平基准线与墙面垂直度，局部超差区域由工长标记后安排次日复工修整。",
				"与楼下邻居沟通噪音时段，严格控制在工作日 09:00-12:00 及 14:00-17:30 内作业。",
				"阶段照片已归档至家庭施工相册，隐蔽管线位置以红蓝记号笔标注并保留尺寸记录。",
			];
			for (let i = 1; i <= 74; i++) {
				const day = dateAfter("2027-01-05T00:00:00Z", i);
				let body = `常规施工日志（编号 RN-${200 + i}）：${pick(details)}`;
				if (i === 28) {
					body = `第 4 周复看样板（编号 RN-${200 + i}）：家人反馈此前浅灰样块在阴天客厅显得偏暗，要求下周结合自然光重新拍板，暂未下单最终瓷砖。`;
				} else if (i === 52) {
					body = `第 6 周【正式变更确认】（编号 RN-${200 + i}）：经全家确认，客厅瓷砖正式改为“暖白柔光砖”，取消原浅灰哑光砖预留；因美缝工期顺延，最终验收日期调整为 2027-03-28。`;
				} else if (i === 64) {
					body = `第 7 周木作复核（编号 RN-${200 + i}）：客厅窗帘盒尺寸误差小于 2mm，吊顶石膏板自攻丝防锈点涂完成，等待腻子打磨。`;
				}
				lines.push(`[${day}] ${body}`);
			}
			return `${lines.join("\n")}\n`;
		}

		case "tile_catalog": {
			const lines: string[] = ["# 建材市场瓷砖选样备忘录（辅助参考，非最终选定单）"];
			const series = ["素色柔光系列", "岩纹通体系列", "砂岩哑光系列", "微水泥质感系列"];
			for (let i = 0; i < 46; i++) {
				lines.push(
					`样块编号 TL-${300 + i}（${pick(series)}）：规格 800x800mm，吸水率 ≤ 0.5%，防滑等级 R10，批次损耗建议预留 ${5 + (i % 4)}%，门店口头交货周期约 ${7 + (i % 6)} 天，具体以签单排期为准。`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "electric_layout": {
			const lines: string[] = ["# 强弱电回路与点位检查清单"];
			const rooms = ["入户玄关", "客厅电视墙", "餐厅边柜", "厨房操作台", "主卫干区", "次卫湿区", "书房书桌"];
			for (let i = 0; i < 82; i++) {
				lines.push(
					`回路点位 EL-${100 + i}（${pick(rooms)}）：底盒深度 50mm，线径 ${i % 2 === 0 ? "2.5mm²" : "4mm²"}，绝缘测试通过，已贴对应回路编号标签并拍照留底。`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "swim_rules": {
			const lines: string[] = [
				"# 碧波游泳馆会员服务须知（2027 修订版）",
				"1. 营业时间：每日 07:00-22:00，每周一 07:00-11:30 池水循环与设备深度维护，暂停开放。",
				"2. 入场须佩戴硅胶泳帽与正规泳装，个人拖鞋不得带入深水区池岸，请按指示通道淋浴后入水。",
				"3. 储物柜仅限当日有效，闭馆后未取物品次日移交前台失物招领处暂存，贵重物品请勿留柜。",
				"4. 年卡会员每周期可申请一次最长 30 天的冻结服务，须提前 3 个工作日凭出差或医疗证明办理。",
				"5. 私教课程如需改期或取消，请至少提前 12 小时在预约入口操作，逾期按已消耗课时记录。",
				"6. 水质余氯、pH 值与水温数据每日 09:00 与 16:00 公示于更衣室门口公告栏及电子屏。",
				"7. 身高 1.2 米以下儿童须由成人全程陪同入水，浅水区严禁跳水、追逐或使用大型充气浮床。",
				"8. 手环遗失或人为损坏需补办时，收取工本费 30 元，原手环余额同步迁移至新手环。",
			];
			const clauses = [
				"请保持更衣室地面干爽，吹风机使用后放回挂架，勿将湿毛巾搭放在插座或电源线附近。",
				"馆内严禁携带玻璃瓶饮料、宠物、滑板及尖锐金属物品进入游泳区域，饮水请移步休息区。",
				"泳道按速度分为慢速、中速、快速与教学专用道，请根据自身配速有序靠右游进并礼让他人。",
				"患急性结膜炎、皮肤外伤或饮酒后谢绝入水，如感头晕胸闷请立即上岸并呼叫值班救生员。",
				"高峰时段前台可能实施分批入场疏导，请配合场馆工作人员按排队顺序刷手环进出闸机。",
				"团体包场或青少年集训期间将提前 48 小时在公告栏张贴泳道调整通知，请提前规划时段。",
			];
			for (let i = 9; i <= 72; i++) {
				lines.push(`${i}. ${pick(clauses)}（条款归档码 SW-${100 + i}，适用于日常进馆与场馆公共秩序管理。）`);
			}
			return `${lines.join("\n")}\n`;
		}

		case "locker_policy": {
			const lines: string[] = ["# 储物柜与租赁物品管理细则"];
			for (let i = 1; i <= 76; i++) {
				lines.push(
					`细则条目 LK-${200 + i}：更衣区第 ${1 + (i % 6)} 排储物柜支持手环感应开启，开关柜门请确认听到落锁提示音，离开前再次复核私人物品并保持柜门虚掩通风。`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "water_quality_archive": {
			const lines: string[] = ["# 泳池每日水质检测历史存档"];
			for (let i = 0; i < 68; i++) {
				const day = dateAfter("2026-12-01T00:00:00Z", i);
				lines.push(
					`[${day}] 早上 09:00 抽检：余氯 ${(0.45 + rand() * 0.25).toFixed(2)} mg/L，pH ${(7.25 + rand() * 0.25).toFixed(2)}，水温 ${(27.2 + rand() * 0.9).toFixed(1)}℃，浊度 ${(0.3 + rand() * 0.3).toFixed(2)} NTU，检测合格。`,
				);
			}
			return `${lines.join("\n")}\n`;
		}

		case "moving_quote": {
			const lines: string[] = [
				"# 搬家服务分项报价与服务条款明细（逐项核对，无汇总行）",
				"说明：本单包含实际计费项、已免费赠送项（0 元）以及已明确放弃的可选增项（不计费），请仅累计“计费状态：生效计费”的项目。",
			];
			const notes = [
				"车辆进出小区须遵守物业限高 2.2 米与地面停放规定，临时停靠不超过 40 分钟。",
				"易碎物品建议提前用气泡膜包裹并贴好方向标签，贵重证照与笔记本电脑建议随身携带。",
				"师傅着统一工服并配备防滑手套、毛毯与捆绑带，楼梯与门框交界处均加装基础护角。",
				"若遇极端暴雨或道路管制，调度专员将提前 3 小时电话沟通顺延档期且不收改期费。",
			];
			for (let i = 1; i <= 78; i++) {
				let entry: string;
				if (i === 9) {
					entry = `[条目 MQ-${pad2(i)}] 基础车费与搬运（含 2 名师傅、厢式货车 1 趟）｜金额：2400 元｜计费状态：生效计费`;
				} else if (i === 35) {
					entry = `[条目 MQ-${pad2(i)}] 拆装衣柜与床架附加费（含双门衣柜与 1.8m 床架）｜金额：600 元｜计费状态：生效计费`;
				} else if (i === 61) {
					entry = `[条目 MQ-${pad2(i)}] 纸箱与缠绕膜耗材（中号箱 15 个、缠绕膜 2 卷）｜金额：200 元｜计费状态：生效计费`;
				} else if (i === 20) {
					entry = `[条目 MQ-${pad2(i)}] 可选钢琴专运服务（报价参考 900 元）｜计费状态：客户已放弃，不计费`;
				} else if (i === 48) {
					entry = `[条目 MQ-${pad2(i)}] 可选深度保洁套餐（报价参考 450 元）｜计费状态：客户已放弃，不计费`;
				} else {
					entry = `[条目 MQ-${pad2(i)}] 常规服务条款（${i % 3 === 0 ? "已包含 0 元" : "说明条目"}）：${pick(notes)}`;
				}
				lines.push(entry);
			}
			return `${lines.join("\n")}\n`;
		}

		case "furniture_offset": {
			const lines: string[] = [
				"# 二手家具上门回收评估记录（逐项登记，无汇总行）",
				"结算规则：仅状态为“已核准抵扣”的评估条目可从搬家尾款中扣除；状态为“未通过评估”或“暂不回收”的条目不计入抵扣。",
			];
			const remarks = [
				"检测木板含水率正常，五金件无明显松动，搬运通道预估满足平板车通行宽度。",
				"拍照留存四面外观与边角磨损细节，待库房调度确认车辆装载顺路路线。",
				"表面存在轻度划痕与日照色差，按二手常规折旧标准记录存档。",
			];
			for (let i = 1; i <= 92; i++) {
				let entry: string;
				if (i === 16) {
					entry = `[回收项 FO-${pad2(i)}] 旧餐桌（实木框架完好）｜评估价：200 元｜状态：已核准抵扣`;
				} else if (i === 52) {
					entry = `[回收项 FO-${pad2(i)}] 旧书柜（四层立式无变形）｜评估价：150 元｜状态：已核准抵扣`;
				} else if (i === 30) {
					entry = `[回收项 FO-${pad2(i)}] 旧布艺沙发（参考估价 300 元）｜状态：未通过评估，不计抵扣（存在明显塌陷）`;
				} else if (i === 71) {
					entry = `[回收项 FO-${pad2(i)}] 旧电脑椅（参考估价 120 元）｜状态：暂不回收，不计抵扣（气压棒老化）`;
				} else {
					entry = `[回收项 FO-${pad2(i)}] 常规勘察备注：${pick(remarks)}`;
				}
				lines.push(entry);
			}
			return `${lines.join("\n")}\n`;
		}

		case "building_access": {
			const lines: string[] = ["# 迁出与迁入小区货梯预约及物业放行记录"];
			for (let i = 1; i <= 46; i++) {
				lines.push(
					`物业登记 BA-${300 + i}：${i % 2 === 0 ? "货梯 1 号" : "货梯 2 号"} 轿厢内径 1.5m x 1.8m x 2.3m，放行时段 08:30-11:30 与 13:30-17:30，搬运人员须在前台登记临时出入证并避免刮伤门套。`,
				);
			}
			return `${lines.join("\n")}\n`;
		}
	}
}
