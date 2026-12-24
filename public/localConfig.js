'use strict'

/**
 * 读取本地配置
 *
 * 写入策略：
 * - setItem 只更新内存，然后异步合并写入（多次连续写入只会落盘一次或两次）
 * - 异步写入先写独立的临时文件，再 rename 覆盖目标文件（原子替换）
 * - setItemSync / flushSync 用于退出、隐藏等场景，取消待执行的异步写入并同步原子落盘
 * - 异步写入在“检查是否过期 + rename”这一步使用同步调用，保证不会被同步写入插队后用旧内容覆盖新内容
 */
const fs = require('fs')
const path = require('path')

// 异步写入的合并延迟（毫秒）
const WRITE_DELAY_MS = 200

/**
 * 判断配置文件是否存在
 */
function isExit() {
	let success = true
	if (!(localConfig.config && typeof localConfig.config === 'object')) {
		success = initConfig()
	}
	return success
}

function tryParseObject(text) {
	try {
		const parsed = JSON.parse(text)
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed
			: null
	} catch (e) {
		return null
	}
}

/**
 * 初始化config
 */
function initConfig() {
	try {
		const configUrl = localConfig.configUrl
		let mainText = null
		try {
			mainText = fs.readFileSync(configUrl, 'utf8')
		} catch (e) {
			mainText = null
		}

		if (mainText !== null) {
			const parsed = tryParseObject(mainText)
			if (parsed) {
				localConfig.config = parsed
				return true
			}
		}

		// 主文件不存在或已损坏时，尝试用残留的临时文件恢复
		for (const tmpUrl of listTempUrls(configUrl)) {
			let tmpText
			try {
				tmpText = fs.readFileSync(tmpUrl, 'utf8')
			} catch (e) {
				continue
			}
			const parsed = tryParseObject(tmpText)
			if (parsed) {
				localConfig.config = parsed
				return true
			}
		}

		if (mainText !== null) {
			// 主文件存在但无法解析，且没有可用的临时文件：
			// 先把损坏的文件备份，避免后续保存直接覆盖掉仍可能人工恢复的数据
			try {
				fs.copyFileSync(configUrl, configUrl + '.corrupt')
			} catch (e) {
				// ignore
			}
			localConfig.config = {}
			return true
		}

		const defalutConfig = {}
		fs.writeFileSync(configUrl, JSON.stringify(defalutConfig))
		localConfig.config = defalutConfig
		return true
	} catch (e) {
		return false
	}
}

function listTempUrls(configUrl) {
	const dir = path.dirname(configUrl)
	const base = path.basename(configUrl)
	let names = []
	try {
		names = fs.readdirSync(dir)
	} catch (e) {
		return []
	}
	return names
		.filter(
			(name) =>
				name === base + '.tmp' ||
				(name.startsWith(base + '.') && name.endsWith('.tmp')),
		)
		.map((name) => path.join(dir, name))
		.map((url) => {
			let mtime = 0
			try {
				mtime = fs.statSync(url).mtimeMs
			} catch (e) {
				// ignore
			}
			return { url, mtime }
		})
		.sort((a, b) => b.mtime - a.mtime)
		.map((item) => item.url)
}

let tmpCounter = 0
function makeTempUrl() {
	tmpCounter++
	return (
		localConfig.configUrl +
		'.' +
		process.pid +
		'.' +
		tmpCounter +
		'.' +
		Date.now() +
		'.tmp'
	)
}

function isBusyError(e) {
	return (
		e &&
		(e.code === 'EPERM' ||
			e.code === 'EBUSY' ||
			e.code === 'EEXIST' ||
			e.code === 'EACCES')
	)
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function sleepSync(ms) {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
	} catch (e) {
		const end = Date.now() + ms
		while (Date.now() < end) {
			// busy wait fallback
		}
	}
}

/**
 * 同步版提交：逻辑与 commitTemp 相同，但等待时阻塞，整个过程同步完成。
 */
function commitTempSync(tmpUrl, targetUrl, content) {
	const delays = [0, 20, 50, 100, 200]
	for (const d of delays) {
		if (d) sleepSync(d)
		try {
			fs.renameSync(tmpUrl, targetUrl)
			return
		} catch (e) {
			if (!isBusyError(e)) {
				unlinkQuiet(tmpUrl)
				throw e
			}
		}
	}
	fs.writeFileSync(targetUrl, content)
	unlinkQuiet(tmpUrl)
}

function unlinkQuiet(url) {
	try {
		fs.unlinkSync(url)
	} catch (e) {
		// ignore
	}
}

/**
 * 同步提交临时文件。generation 不为 null 时，若期间发生过更新的同步写入，
 * 则放弃本次提交（返回 'stale'）。检查与 renameSync 之间没有 await，
 * 因此不会被其他写入插队。
 * Windows 上目标文件被占用时 rename 可能报 EPERM/EBUSY 等，短暂等待后重试；
 * 仍失败则退化为直接覆盖写目标文件。
 */
async function commitTemp(tmpUrl, targetUrl, content, generation, asyncWait) {
	const delays = [0, 20, 50, 100, 200]
	const stale = () => generation !== null && generation !== syncGeneration
	for (const d of delays) {
		if (d) {
			if (asyncWait) await sleep(d)
			else sleepSync(d)
		}
		if (stale()) {
			unlinkQuiet(tmpUrl)
			return 'stale'
		}
		try {
			fs.renameSync(tmpUrl, targetUrl)
			return 'ok'
		} catch (e) {
			if (!isBusyError(e)) {
				unlinkQuiet(tmpUrl)
				throw e
			}
		}
	}
	if (stale()) {
		unlinkQuiet(tmpUrl)
		return 'stale'
	}
	fs.writeFileSync(targetUrl, content)
	unlinkQuiet(tmpUrl)
	return 'ok'
}

// ---- 写入调度状态 ----
let dirty = false // 内存中有尚未落盘的修改
let timer = null // 合并延迟定时器
let writing = null // 正在进行的异步写入 Promise
// 每次成功的同步写入都会递增该序号；异步写入开始时记录序号，
// 若提交前发生过同步写入，则异步写入的内容已过期，放弃提交。
let syncGeneration = 0

function serialize() {
	return JSON.stringify(localConfig.config)
}

function scheduleWrite(delay) {
	if (timer) return
	timer = setTimeout(
		() => {
			timer = null
			startAsyncWrite()
		},
		delay === undefined ? WRITE_DELAY_MS : delay,
	)
}

function startAsyncWrite() {
	if (writing) return writing
	if (!dirty) return Promise.resolve(true)
	dirty = false
	const generation = syncGeneration
	const targetUrl = localConfig.configUrl
	const tmpUrl = makeTempUrl()
	let content
	try {
		content = serialize()
	} catch (e) {
		dirty = true
		return Promise.resolve(false)
	}
	writing = (async () => {
		try {
			await fs.promises.writeFile(tmpUrl, content)
			const result = await commitTemp(
				tmpUrl,
				targetUrl,
				content,
				generation,
				true,
			)
			// 'stale' 表示期间已有同步写入把更新的内容落盘，无需重写
			return result === 'ok' || result === 'stale'
		} catch (e) {
			dirty = true
			return false
		}
	})().then((ok) => {
		writing = null
		if (dirty && !timer) {
			// 写入期间又有新的修改，或者本次失败，安排下一次写入
			scheduleWrite(ok ? WRITE_DELAY_MS : 1000)
		}
		return ok
	})
	return writing
}

/**
 * 同步落盘（原子写入）。没有未保存修改、且没有正在进行的异步写入时不做任何事。
 * 若有异步写入正在进行，则同步重写一次当前内存内容并使其过期，
 * 避免进程在异步写入完成前退出导致丢数据。
 */
function flushSync() {
	if (timer) {
		clearTimeout(timer)
		timer = null
	}
	if (!dirty && !writing) return true
	if (!(localConfig.config && typeof localConfig.config === 'object')) {
		return false
	}
	const targetUrl = localConfig.configUrl
	const tmpUrl = makeTempUrl()
	try {
		const content = serialize()
		fs.writeFileSync(tmpUrl, content)
		// 提交成功后递增序号，让正在进行的异步写入在提交前发现自己已过期
		commitTempSync(tmpUrl, targetUrl, content)
		syncGeneration++
		dirty = false
		return true
	} catch (e) {
		unlinkQuiet(tmpUrl)
		dirty = true
		return false
	}
}

const localConfig = {
	config: null,
	configUrl: path.join(__dirname, './localConfig.json'),
	setStoragePath: (path) => {
		localConfig.configUrl = path
	},
	getStoragePath: () => {
		return localConfig.configUrl
	},
	getItem: (key) => {
		const success = isExit()
		if (success) {
			const result = localConfig.config[key]
			return result !== undefined && result !== null ? result : ''
		}
		return null
	},
	setItem: (key, value) => {
		let success = isExit()
		if (success) {
			const config = Object.assign({}, localConfig.config)
			config[key] = value
			localConfig.config = config
			dirty = true
			scheduleWrite()
			return true
		}
		return false
	},
	/**
	 * 同步写入：更新内存并立即同步原子落盘
	 */
	setItemSync: (key, value) => {
		let success = isExit()
		if (success) {
			const config = Object.assign({}, localConfig.config)
			config[key] = value
			localConfig.config = config
			dirty = true
			return flushSync()
		}
		return false
	},
	flushSync,
	getAll: () => {
		let success = isExit()
		if (success) {
			return localConfig.config
		}
		return null
	},
	removeItem: (key) => {
		const value = localConfig.getItem(key)
		if (value) {
			const config = Object.assign({}, localConfig.config)
			delete config[key]
			localConfig.config = config
			dirty = true
			scheduleWrite()
			return true
		}
		return false
	},
	clear: () => {
		let success = isExit()
		if (success) {
			localConfig.config = {}
			dirty = true
			return flushSync()
		}
		return false
	},
}

// 进程退出前尽量把未落盘的修改写入
try {
	process.on('exit', () => {
		flushSync()
	})
} catch (e) {
	// ignore
}

module.exports = localConfig
