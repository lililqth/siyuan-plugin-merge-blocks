/* global window, document, Node */
/**
 * 思源笔记插件：合并选中块（Merge Blocks）
 *
 * 将编辑器中多选的多个块合并为一个块，保留第一个块的 ID、类型与属性。
 * 支持：
 *   - 段落：文本按软换行（<br>）拼接，保留行内格式；
 *   - 同级标题：文本按空格拼接，保留行内格式；
 *   - 代码块：代码按换行拼接，语言沿用第一个块；
 *   - 同一列表中的多个列表项：合并为一个列表项；
 *   - 同类型列表（ul/ol/tl）：合并为一个列表；
 *   - 多个块引用：合并为一个块引用。
 *
 * 实现方式：先构造合并后的第一个块 DOM，再通过 /api/transactions 把
 * “更新第一个块 + 删除其余块”作为一笔事务提交，因此一次撤销即可恢复。
 */

const {Plugin, showMessage, fetchSyncPost, Setting} = require("siyuan");

const FALLBACK_TEXT = {
    zh_CN: {
        menuMerge: "合并选中块",
        commandMerge: "合并选中块",
        shortcutSettingTitle: "合并快捷键",
        shortcutSettingDesc: "默认 {default}。点击输入框后按下组合键；按 Esc 取消，按 Backspace 清除（清除后仍可使用右键菜单）。",
        shortcutPlaceholder: "点击后按下快捷键",
        shortcutRecording: "请按下组合键…",
        shortcutNotSet: "未设置",
        shortcutReset: "恢复默认",
        shortcutInvalid: "快捷键至少需要 ⌘、⌃ 或 ⌥ 中的一个（⇧ 不能单独使用）",
        shortcutSaved: "合并快捷键已更新为 {shortcut}",
        shortcutCleared: "已清除合并快捷键，仍可通过右键菜单合并",
        shortcutResetDone: "已恢复默认快捷键 {shortcut}",
        shortcutSaveFailed: "快捷键保存失败：",
        needTwo: "请先选中至少两个块",
        sameType: "只能合并相同类型的块",
        headingLevel: "只能合并同级标题",
        listSubtype: "只能合并相同类型的列表",
        listItems: "只能合并同一列表中的列表项",
        listItemChildren: "含有子块的列表项暂不支持合并",
        unsupported: "暂不支持合并该类型块",
        readonly: "当前文档为只读状态，无法合并",
        noEditor: "请先在编辑器中选中多个块",
        failed: "合并失败：",
        merged: "已合并 {count} 个块",
        busy: "正在合并，请稍候",
    },
    en_US: {
        menuMerge: "Merge selected blocks",
        commandMerge: "Merge selected blocks",
        shortcutSettingTitle: "Merge shortcut",
        shortcutSettingDesc: "Default {default}. Click the field and press a key combination. Press Esc to cancel, Backspace to clear (the block menu still works).",
        shortcutPlaceholder: "Click, then press a shortcut",
        shortcutRecording: "Press a key combination…",
        shortcutNotSet: "Not set",
        shortcutReset: "Reset to default",
        shortcutInvalid: "The shortcut needs at least one of ⌘, ⌃ or ⌥ (⇧ alone is not enough)",
        shortcutSaved: "Merge shortcut updated to {shortcut}",
        shortcutCleared: "Merge shortcut cleared; the block menu still works",
        shortcutResetDone: "Default shortcut restored: {shortcut}",
        shortcutSaveFailed: "Failed to save shortcut: ",
        needTwo: "Select at least two blocks first",
        sameType: "Only blocks of the same type can be merged",
        headingLevel: "Only headings of the same level can be merged",
        listSubtype: "Only lists of the same type can be merged",
        listItems: "Only list items in the same list can be merged",
        listItemChildren: "List items with child blocks cannot be merged yet",
        unsupported: "Merging this block type is not supported yet",
        readonly: "The document is read-only",
        noEditor: "Select multiple blocks in an editor first",
        failed: "Merge failed: ",
        merged: "Merged {count} blocks",
        busy: "Merging, please wait",
    },
};

const SUPPORTED_TYPES = new Set([
    "NodeParagraph",
    "NodeHeading",
    "NodeCodeBlock",
    "NodeList",
    "NodeListItem",
    "NodeBlockquote",
]);

class MergeBlocksPlugin extends Plugin {
    onload() {
        this._busy = false;
        this._settings = {};
        this._recording = false;
        this._shortcutInput = null;

        // 读取插件自己的设置（快捷键等）。loadData 失败时使用默认值。
        this.loadData("settings").then(data => {
            if (data && typeof data === "object" && typeof data.shortcut === "string") {
                this._settings.shortcut = data.shortcut;
                this.refreshShortcutInput();
            }
        }).catch(error => {
            console.warn("[merge-blocks] load settings failed", error);
        });

        this._blockIconHandler = (event) => {
            const detail = event && event.detail;
            if (!detail || !detail.menu || !detail.protyle) {
                return;
            }
            const elements = this.getSelectedElements(detail.protyle, detail.blockElements);
            if (elements.length < 2) {
                return;
            }
            detail.menu.addItem({
                icon: "iconSuper",
                label: this.text("menuMerge"),
                click: () => {
                    void this.merge(detail.protyle, elements);
                },
            });
        };
        this.eventBus.on("click-blockicon", this._blockIconHandler);

        this.addCommand({
            langKey: "mergeSelectedBlocks",
            langText: this.text("commandMerge"),
            // 快捷键由插件设置项和 keydown 处理器负责；不在这里注册固定的
            // 默认键，避免清除设置后仍被命令的旧快捷键触发。
            hotkey: "",
            callback: (context) => {
                const protyle = context && context.protyle;
                if (!protyle) {
                    showMessage(this.text("noEditor"), 3000);
                    return;
                }
                const elements = this.getSelectedElements(protyle);
                void this.merge(protyle, elements);
            },
        });

        // 设置 → 插件 → 合并块 → 齿轮
        this.setting = new Setting({});
        this.setting.addItem({
            title: this.text("shortcutSettingTitle"),
            description: this.text("shortcutSettingDesc").replace("{default}", this.defaultShortcut()),
            createActionElement: () => this.createShortcutSetting(),
            direction: "row",
        });

        // 思源各版本对插件命令默认快捷键的注册时机并不完全一致，
        // 这里统一监听一次，保证设置项里的快捷键始终生效。
        this._keydownHandler = (event) => {
            if (this.isShortcutInput(event.target)) {
                return;
            }
            if (event.defaultPrevented || event.isComposing || !this.matchesShortcut(event)) {
                return;
            }
            const protyle = this.getActiveProtyle();
            const elements = protyle ? this.getSelectedElements(protyle) : [];
            if (elements.length < 2) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            void this.merge(protyle, elements);
        };
        window.addEventListener("keydown", this._keydownHandler, true);
    }

    onunload() {
        if (this._blockIconHandler) {
            this.eventBus.off("click-blockicon", this._blockIconHandler);
            this._blockIconHandler = null;
        }
        if (this._keydownHandler) {
            window.removeEventListener("keydown", this._keydownHandler, true);
            this._keydownHandler = null;
        }
        if (this.setting && typeof this.setting.close === "function") {
            try {
                this.setting.close();
            } catch (error) {
                // 设置窗口可能已关闭。
            }
        }
        this._shortcutInput = null;
    }

    isMac() {
        const os = window.siyuan && window.siyuan.config && window.siyuan.config.system &&
            window.siyuan.config.system.os;
        return os === "darwin" ||
            /Mac|iPhone|iPad/.test((window.navigator && window.navigator.platform) || "");
    }

    defaultShortcut() {
        return this.isMac() ? "⌥⇧⌘M" : "Ctrl+Alt+Shift+M";
    }

    getShortcut() {
        // 插件设置优先；显式保存空字符串表示停用快捷键。
        if (typeof this._settings.shortcut === "string") {
            return this._settings.shortcut;
        }
        const keymap = window.siyuan && window.siyuan.config && window.siyuan.config.keymap;
        const entry = keymap && keymap.plugin && keymap.plugin[this.name] &&
            keymap.plugin[this.name].mergeSelectedBlocks;
        if (entry && (entry.custom || entry.default)) {
            return entry.custom || entry.default;
        }
        return this.defaultShortcut();
    }

    isShortcutInput(target) {
        return !!(target && target.closest && target.closest("[data-merge-shortcut-input]"));
    }

    refreshShortcutInput() {
        if (!this._shortcutInput || this._recording) {
            return;
        }
        this._shortcutInput.value = this.formatShortcut(this.getShortcut());
    }

    formatShortcut(shortcut) {
        return shortcut || this.text("shortcutNotSet");
    }

    createShortcutSetting() {
        const wrap = document.createElement("div");
        wrap.style.display = "flex";
        wrap.style.alignItems = "center";
        wrap.style.gap = "8px";
        wrap.style.minWidth = "250px";
        wrap.style.justifyContent = "flex-end";
        wrap.dataset.mergeShortcutInput = "true";

        const input = document.createElement("input");
        input.type = "text";
        input.readOnly = true;
        input.className = "b3-text-field";
        input.style.width = "180px";
        input.style.textAlign = "center";
        input.style.cursor = "pointer";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.dataset.mergeShortcutInput = "true";
        input.title = this.text("shortcutSettingDesc")
            .replace("{default}", this.defaultShortcut());
        input.placeholder = this.text("shortcutPlaceholder");
        input.value = this.formatShortcut(this.getShortcut());

        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "b3-button b3-button--outline";
        reset.textContent = this.text("shortcutReset");
        reset.style.whiteSpace = "nowrap";

        const beginRecording = () => {
            if (this._recording) {
                return;
            }
            this._recording = true;
            this._shortcutInput = input;
            input.value = "";
            input.placeholder = this.text("shortcutRecording");
        };
        const endRecording = () => {
            if (!this._recording) {
                return;
            }
            this._recording = false;
            input.placeholder = this.text("shortcutPlaceholder");
            input.value = this.formatShortcut(this.getShortcut());
        };

        input.addEventListener("focus", beginRecording);
        input.addEventListener("blur", endRecording);
        input.addEventListener("keydown", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.isComposing) {
                return;
            }
            if (event.key === "Escape") {
                endRecording();
                input.blur();
                return;
            }
            if ((event.key === "Backspace" || event.key === "Delete") &&
                !event.metaKey && !event.ctrlKey && !event.altKey) {
                this._recording = false;
                input.blur();
                void this.setShortcut("");
                return;
            }
            if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"].includes(event.key)) {
                return;
            }
            const shortcut = this.eventToShortcut(event);
            if (!shortcut) {
                showMessage(this.text("shortcutInvalid"), 2500);
                return;
            }
            this._recording = false;
            input.placeholder = this.text("shortcutPlaceholder");
            input.value = this.formatShortcut(shortcut);
            input.blur();
            void this.setShortcut(shortcut);
        });
        reset.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._recording = false;
            input.placeholder = this.text("shortcutPlaceholder");
            input.value = this.formatShortcut(this.defaultShortcut());
            void this.setShortcut(this.defaultShortcut(), true);
        });

        wrap.append(input, reset);
        this._shortcutInput = input;
        return wrap;
    }

    eventToShortcut(event) {
        const key = this.eventKey(event);
        if (!key) {
            return "";
        }
        // 至少需要一个修饰键；单独 Shift 容易与正常输入冲突。
        if (!event.metaKey && !event.ctrlKey && !event.altKey) {
            return "";
        }
        const mac = this.isMac();
        if (mac) {
            let shortcut = "";
            if (event.ctrlKey) {
                shortcut += "⌃";
            }
            if (event.altKey) {
                shortcut += "⌥";
            }
            if (event.shiftKey) {
                shortcut += "⇧";
            }
            if (event.metaKey) {
                shortcut += "⌘";
            }
            return shortcut + key;
        }
        const parts = [];
        if (event.ctrlKey) {
            parts.push("Ctrl");
        }
        if (event.altKey) {
            parts.push("Alt");
        }
        if (event.shiftKey) {
            parts.push("Shift");
        }
        if (event.metaKey) {
            parts.push("Meta");
        }
        parts.push(key);
        return parts.join("+");
    }

    eventKey(event) {
        const code = String(event.code || "");
        if (/^Key[A-Z]$/.test(code)) {
            return code.slice(3);
        }
        if (/^Digit[0-9]$/.test(code)) {
            return code.slice(5);
        }
        if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) {
            return code;
        }
        if (code === "Space" || event.key === " ") {
            return "Space";
        }
        const key = String(event.key || "");
        if (!key || key === "Unidentified") {
            return "";
        }
        if (key.length === 1) {
            return key.toUpperCase();
        }
        if (/^(Arrow|Page|Home|End|Insert|Delete|Tab|Enter|Backspace)/.test(key)) {
            return key;
        }
        return "";
    }

    matchesShortcut(event) {
        const hotkey = this.getShortcut();
        if (!hotkey) {
            return false;
        }
        const alt = /⌥|Alt/i.test(hotkey);
        const shift = /⇧|Shift/i.test(hotkey);
        const meta = /⌘|Meta|Command|Cmd|Win|Windows/i.test(hotkey);
        const ctrl = /⌃|Ctrl|Control/i.test(hotkey);
        if (Boolean(event.altKey) !== alt || Boolean(event.shiftKey) !== shift ||
            Boolean(event.metaKey) !== meta || Boolean(event.ctrlKey) !== ctrl) {
            return false;
        }

        // 支持两种保存格式：macOS 的 "⌥⇧⌘M" 和 Windows/Linux 的 "Ctrl+Alt+Shift+M"。
        let key = hotkey.replace(/[⌥⇧⌘⌃]/g, "");
        key = key.split("+").pop() || "";
        key = key
            .replace(/Alt|Shift|Meta|Ctrl|Control|Command|Cmd|Win|Windows/gi, "")
            .trim()
            .toUpperCase();
        if (!key) {
            return false;
        }

        const pressed = String(event.key || "").toUpperCase();
        const code = String(event.code || "");
        const codeKey = code.replace(/^Key/, "").replace(/^Digit/, "").toUpperCase();
        return pressed === key || codeKey === key;
    }

    setShortcut(shortcut, isReset) {
        this._settings = Object.assign({}, this._settings, {shortcut});
        this.refreshShortcutInput();
        this.saveData("settings", this._settings).then(response => {
            if (response && response.code !== 0) {
                throw new Error((response && response.msg) || "save failed");
            }
            if (!shortcut) {
                showMessage(this.text("shortcutCleared"), 3000);
            } else if (isReset) {
                showMessage(this.text("shortcutResetDone").replace("{shortcut}", shortcut), 3000);
            } else {
                showMessage(this.text("shortcutSaved").replace("{shortcut}", shortcut), 2500);
            }
        }).catch(error => {
            console.error("[merge-blocks] save settings failed", error);
            const message = error && error.message ? error.message : String(error);
            showMessage(this.text("shortcutSaveFailed") + message, 5000, "error");
        });
    }

    /**
     * 遍历思源布局，取得当前打开的 Protyle 实例。
     */
    getProtyles() {
        const protyles = [];
        const seen = new Set();
        const visited = new WeakSet();
        const visit = (node, depth) => {
            if (!node || depth > 8 || typeof node !== "object" || visited.has(node)) {
                return;
            }
            visited.add(node);
            const protyle = node.editor && node.editor.protyle;
            if (protyle && protyle.wysiwyg && protyle.wysiwyg.element && !seen.has(protyle)) {
                seen.add(protyle);
                protyles.push(protyle);
            }
            if (Array.isArray(node.children)) {
                node.children.forEach(child => visit(child, depth + 1));
            }
            if (node.model) {
                visit(node.model, depth + 1);
            }
            if (node.editor) {
                visit(node.editor, depth + 1);
            }
        };
        visit(window.siyuan && window.siyuan.layout && window.siyuan.layout.centerLayout, 0);
        return protyles;
    }

    getActiveProtyle() {
        const protyles = this.getProtyles();
        const active = document.activeElement;
        return protyles.find(protyle =>
            protyle.element && active && protyle.element.contains(active)) ||
            protyles.find(protyle =>
                protyle.wysiwyg &&
                protyle.wysiwyg.element.querySelectorAll(".protyle-wysiwyg--select").length > 1) ||
            protyles.find(protyle => protyle.element && protyle.element.offsetParent !== null) ||
            null;
    }

    text(key) {
        const lang = (window.siyuan && window.siyuan.config && window.siyuan.config.lang) || "zh_CN";
        const own = this.i18n && this.i18n[key];
        if (own) {
            return own;
        }
        const dict = FALLBACK_TEXT[lang] || FALLBACK_TEXT.zh_CN;
        return dict[key] || FALLBACK_TEXT.zh_CN[key] || key;
    }

    /**
     * 取得当前编辑器中多选的块，按文档顺序返回。
     * 如果 DOM 上没有多选标记，则退回右键菜单事件给出的 blockElements。
     */
    getSelectedElements(protyle, fallback) {
        if (!protyle || !protyle.wysiwyg || !protyle.wysiwyg.element) {
            return [];
        }
        const root = protyle.wysiwyg.element;
        let elements = Array.from(root.querySelectorAll(".protyle-wysiwyg--select"))
            .filter(el => el.getAttribute("data-node-id") && !el.closest(".protyle-wysiwyg__embed"));
        if (elements.length < 2 && fallback) {
            elements = Array.from(fallback).filter(el =>
                el && el.isConnected && el.getAttribute("data-node-id") &&
                !el.closest(".protyle-wysiwyg__embed"));
        }

        // 去掉重复项，以及“父块也被选中”的嵌套子块，避免重复删除。
        const seen = new Set(elements);
        elements = elements.filter(el => {
            let parent = el.parentElement;
            while (parent && parent !== root) {
                if (seen.has(parent)) {
                    return false;
                }
                parent = parent.parentElement;
            }
            return true;
        });

        return elements.sort((a, b) =>
            (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    }

    async merge(protyle, elements) {
        if (this._busy) {
            showMessage(this.text("busy"), 2000);
            return;
        }
        this._busy = true;
        try {
            if (!protyle || !protyle.wysiwyg) {
                showMessage(this.text("noEditor"), 3000);
                return;
            }
            if (protyle.disabled) {
                showMessage(this.text("readonly"), 3000);
                return;
            }

            // 先提交尚未保存的输入，避免合并时覆盖正在输入的文本。
            if (protyle.wysiwyg && typeof protyle.wysiwyg.flushPendingInput === "function") {
                await protyle.wysiwyg.flushPendingInput();
            }

            const selected = this.getSelectedElements(protyle, elements);
            if (selected.length < 2) {
                showMessage(this.text("needTwo"), 3000);
                return;
            }

            const plan = this.buildPlan(selected, protyle);
            if (!plan) {
                return;
            }

            const response = await fetchSyncPost("/api/transactions", {
                session: protyle.id || "",
                app: "siyuan",
                reqId: Date.now(),
                transactions: [{
                    doOperations: plan.doOperations,
                    undoOperations: plan.undoOperations,
                }],
            });
            if (!response || response.code !== 0) {
                throw new Error((response && response.msg) || this.text("failed"));
            }

            // 通知前端撤销栈刷新。内核已在 commit 后记录全局撤销项，这里补上按钮态。
            try {
                if (protyle.undo && typeof protyle.undo.add === "function") {
                    protyle.undo.add(plan.doOperations, plan.undoOperations, protyle);
                }
            } catch (error) {
                console.warn("[merge-blocks] refresh undo state failed", error);
            }

            // 让编辑器重新读取已提交的结构。事务本身已由内核记录，可一次撤销。
            const instance = protyle.getInstance ? protyle.getInstance() : (protyle.protyle || protyle);
            if (instance && typeof instance.reload === "function" && !protyle.lite) {
                instance.reload(false);
            }
            setTimeout(() => this.focusBlock(protyle, plan.firstId), 120);
            showMessage(this.text("merged").replace("{count}", String(selected.length)), 2000);
        } catch (error) {
            console.error("[merge-blocks]", error);
            const message = error && error.message ? error.message : String(error);
            showMessage(this.text("failed") + message, 5000, "error");
        } finally {
            this._busy = false;
        }
    }

    buildPlan(elements, protyle) {
        const first = elements[0];
        const type = first.getAttribute("data-type");
        if (!SUPPORTED_TYPES.has(type)) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }
        if (elements.some(el => el.getAttribute("data-type") !== type)) {
            showMessage(this.text("sameType"), 3000);
            return null;
        }

        let firstClone;
        if (type === "NodeParagraph" || type === "NodeHeading" || type === "NodeCodeBlock") {
            firstClone = this.buildSimple(first, elements, type);
        } else if (type === "NodeListItem") {
            firstClone = this.buildListItems(first, elements);
        } else if (type === "NodeList") {
            firstClone = this.buildLists(first, elements);
        } else if (type === "NodeBlockquote") {
            firstClone = this.buildBlockquotes(first, elements);
        } else {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }
        if (!firstClone) {
            return null;
        }

        const firstId = first.getAttribute("data-node-id");
        const doOperations = [{
            action: "update",
            id: firstId,
            data: this.serialize(firstClone),
        }];

        // 撤销操作与提交操作一一对应：先恢复第一个块，再按原顺序把被删块插回原位。
        const undoOperations = [{
            action: "update",
            id: firstId,
            data: first.outerHTML,
        }];
        const parentId = this.getBlockParentId(first, protyle);
        elements.slice(1).forEach(el => {
            const id = el.getAttribute("data-node-id");
            if (!id) {
                return;
            }
            doOperations.push({action: "delete", id});
            const previous = this.getPreviousBlock(el);
            const next = this.getNextBlock(el);
            const undo = {
                action: "insert",
                id,
                data: el.outerHTML,
                parentID: parentId,
            };
            if (previous) {
                undo.previousID = previous.getAttribute("data-node-id");
            } else if (next) {
                undo.nextID = next.getAttribute("data-node-id");
            }
            undoOperations.push(undo);
        });
        return {firstId, doOperations, undoOperations};
    }

    getBlockParentId(element, protyle) {
        let parent = element.parentElement;
        while (parent) {
            const id = parent.getAttribute("data-node-id");
            if (id) {
                return id;
            }
            parent = parent.parentElement;
        }
        return (protyle && protyle.block && (protyle.block.parentID || protyle.block.rootID)) || "";
    }

    getPreviousBlock(element) {
        let node = element.previousElementSibling;
        while (node) {
            if (node.getAttribute("data-node-id") && node.getAttribute("data-type")) {
                return node;
            }
            node = node.previousElementSibling;
        }
        return null;
    }

    getNextBlock(element) {
        let node = element.nextElementSibling;
        while (node) {
            if (node.getAttribute("data-node-id") && node.getAttribute("data-type")) {
                return node;
            }
            node = node.nextElementSibling;
        }
        return null;
    }

    buildSimple(first, elements, type) {
        if (type === "NodeHeading") {
            const level = first.getAttribute("data-subtype") || "";
            if (elements.some(el => (el.getAttribute("data-subtype") || "") !== level)) {
                showMessage(this.text("headingLevel"), 3000);
                return null;
            }
        }

        const editables = elements.map(el => this.getEditable(el));
        if (editables.some(item => !item)) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }

        let merged;
        if (type === "NodeCodeBlock") {
            // 代码块：保留原始换行，语言沿用第一个块。
            merged = editables.map(item => item.textContent || "").join("\n");
        } else if (type === "NodeHeading") {
            merged = editables.map(item => this.inlineHTML(item)).join(" ");
        } else {
            merged = editables.map(item => this.inlineHTML(item)).join("<br>");
        }

        const clone = this.cloneBlock(first, true);
        const target = this.getEditable(clone);
        if (!target) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }
        if (type === "NodeCodeBlock") {
            target.textContent = merged;
        } else {
            target.innerHTML = merged;
        }
        return clone;
    }

    buildListItems(first, elements) {
        const parent = first.parentElement;
        if (elements.some(el => el.parentElement !== parent)) {
            showMessage(this.text("listItems"), 3000);
            return null;
        }

        const paragraphs = elements.map(el => this.getFirstParagraph(el));
        if (paragraphs.some(item => !item)) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }
        for (const item of elements) {
            const paragraph = this.getFirstParagraph(item);
            const extra = Array.from(item.children).filter(child =>
                child.getAttribute("data-node-id") && child !== paragraph);
            if (extra.length > 0) {
                showMessage(this.text("listItemChildren"), 3000);
                return null;
            }
        }

        const editables = paragraphs.map(item => this.getEditable(item));
        if (editables.some(item => !item)) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }

        const clone = this.cloneBlock(first, true);
        const firstParagraph = this.getFirstParagraph(clone);
        const target = firstParagraph && this.getEditable(firstParagraph);
        if (!target) {
            showMessage(this.text("unsupported"), 3000);
            return null;
        }
        target.innerHTML = editables.map(item => this.inlineHTML(item)).join("<br>");
        return clone;
    }

    buildLists(first, elements) {
        const subtype = first.getAttribute("data-subtype") || "";
        if (elements.some(el => (el.getAttribute("data-subtype") || "") !== subtype)) {
            showMessage(this.text("listSubtype"), 3000);
            return null;
        }

        const clone = this.cloneBlock(first, true);
        for (const list of elements.slice(1)) {
            for (const child of Array.from(list.children)) {
                if (child.getAttribute("data-type") === "NodeListItem") {
                    this.appendBeforeAttr(clone, this.cloneBlock(child, false));
                }
            }
        }
        return clone;
    }

    buildBlockquotes(first, elements) {
        const clone = this.cloneBlock(first, true);
        for (const quote of elements.slice(1)) {
            for (const child of Array.from(quote.children)) {
                if (child.hasAttribute("data-node-id") &&
                    !child.classList.contains("protyle-attr")) {
                    this.appendBeforeAttr(clone, this.cloneBlock(child, false));
                }
            }
        }
        return clone;
    }

    getFirstParagraph(item) {
        return Array.from(item.children).find(child =>
            child.getAttribute("data-type") === "NodeParagraph") || null;
    }

    getEditable(element) {
        if (!element) {
            return null;
        }
        if (element.getAttribute("data-type") === "NodeCodeBlock") {
            const code = element.querySelector('.hljs [contenteditable="true"]') ||
                element.querySelector('.hljs div[contenteditable="true"]');
            if (code) {
                return code;
            }
        }
        const direct = Array.from(element.children).find(child =>
            child.getAttribute("contenteditable") === "true");
        return direct || element.querySelector('[contenteditable="true"]');
    }

    inlineHTML(editable) {
        return (editable.innerHTML || "").replace(/<wbr\b[^>]*>/gi, "");
    }

    cloneBlock(element, keepRootId) {
        const clone = element.cloneNode(true);
        const nodes = [clone, ...clone.querySelectorAll("*")];
        nodes.forEach(node => {
            node.classList.remove("protyle-wysiwyg--select");
            node.removeAttribute("data-node-index");
            node.removeAttribute("updated");
            node.removeAttribute("data-editing");
            if (!keepRootId || node !== clone) {
                node.removeAttribute("data-node-id");
            }
        });
        clone.querySelectorAll("wbr").forEach(node => node.remove());
        return clone;
    }

    appendBeforeAttr(container, child) {
        const attr = Array.from(container.children).find(item =>
            item.classList.contains("protyle-attr"));
        if (attr) {
            container.insertBefore(child, attr);
        } else {
            container.appendChild(child);
        }
    }

    serialize(element) {
        // 第一个块的 ID 必须保留；其余无关属性在 cloneBlock 中已清理。
        return element.outerHTML;
    }

    focusBlock(protyle, id) {
        if (!protyle || !protyle.wysiwyg || !protyle.wysiwyg.element || !id) {
            return;
        }
        const element = protyle.wysiwyg.element.querySelector(`[data-node-id="${id}"]`);
        if (!element) {
            return;
        }
        const editable = element.querySelector('[contenteditable="true"]');
        if (!editable) {
            return;
        }
        try {
            editable.focus({preventScroll: true});
            const range = document.createRange();
            range.selectNodeContents(editable);
            range.collapse(false);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
        } catch (error) {
            // 光标恢复失败不影响合并结果。
        }
    }
}

module.exports = MergeBlocksPlugin;
