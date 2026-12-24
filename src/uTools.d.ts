/**
 * 本地配置存储接口。
 * 与 localStorage 类似，但数据保存在本地文件中；
 * 值可以是字符串，也可以是可 JSON 序列化的对象（直接存入配置 JSON，避免二次转义）。
 */
interface LocalConfigStorage {
	/** 读取配置项，不存在时返回空字符串；旧数据可能是 JSON 字符串，新数据可能是对象 */
	getItem(key: string): any
	/** 异步合并写入（先写临时文件再原子替换） */
	setItem(key: string, value: any): boolean
	/** 同步原子写入，用于退出、隐藏等场景 */
	setItemSync?(key: string, value: any): boolean
	/** 取消待执行的异步写入，并把未保存的修改同步原子落盘 */
	flushSync?(): boolean
	getAll(): Record<string, any> | null
	removeItem(key: string): boolean
	clear(): boolean
	setStoragePath?(path: string): void
	getStoragePath?(): string
}

interface OpenFileOption {
	title?: string
	defaultPath?: string
	buttonLabel?: string
	filters?: { name: string; extensions: string[] }[]
	properties?: Array<
		| 'openFile'
		| 'openDirectory'
		| 'multiSelections'
		| 'showHiddenFiles'
		| 'createDirectory'
		| 'promptToCreate'
		| 'noResolveAliases'
		| 'treatPackageAsDirectory'
		| 'dontAddToRecent'
	>
	message?: string
	securityScopedBookmarks?: boolean
}

interface Window {
	preload: {
		/**
		 * 本地配置存储接口，用于持久化存储本地配置信息
		 * 类似于 localStorage，但数据存储在本地文件系统中
		 */
		localConfig: LocalConfigStorage
		/**
		 * 打开一个文件，并返回File对象
		 * @param options 参数
		 * @return 返回File对象
		 */
		openFile(options: OpenFileOption): Promise<File>
		/**
		 * 打开多个文件，并返回File对象数组
		 * @param options 对话框选项
		 * @returns 返回File对象数组
		 */
		openFiles(options: OpenFileOption): Promise<File[]>
		/**
		 * 从url下载一个文件到指定目录
		 * @param url 链接
		 * @param path 要保存的文件路径，包含文件名
		 */
		downloadFileFromUrl(url: string, path: string): Promise<void>
		/**
		 * 下载一个文件
		 * @param data 文件内容，可以使blob(file)或ArrayBuffer或者链接或者DATA URL
		 * @param name 文件名
		 * @return 文件保存的路径
		 */
		downloadFile(
			data: string | Blob | ArrayBuffer,
			name: string,
		): Promise<string>
	}
}
