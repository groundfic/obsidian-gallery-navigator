/* i18n.js 的型別宣告（只給 peek.ts 的型別檢查與 lint 用，不會進建置檔）。
   沒有它，t() 會被當成 any，連帶讓每個用到 t() 的地方都被上架檢查警告。 */
export function t(key: string, vars?: Record<string, string | number>): string;
