import { App, Button } from "antd";
import { useCallback } from "react";
import type { ChooseVideoOutput } from "@/services/api/comfy-workflow";

// A history response can include previews and unrelated branches. Never preselect a file.
export function useChooseVideoOutput() {
    const { modal } = App.useApp();
    return useCallback<ChooseVideoOutput>(choices => new Promise(resolve => {
        const finish = (index: number) => { resolve(index); dialog.destroy(); };
        const dialog = modal.confirm({
            title: "选择要找回的成片",
            icon: null,
            closable: true,
            footer: null,
            afterClose: () => resolve(-1),
            content: (
                <div className="space-y-2">
                    <p>原任务没有唯一可确认的成片。请核对输出节点和文件名，选择后只下载，不会重新生成。</p>
                    <div className="max-h-64 overflow-auto">
                        {choices.map((item, index) => (
                            <Button key={index} block type="text" className="!h-auto !justify-start !whitespace-normal !text-left" onClick={() => finish(index)}>
                                <span className="break-all">#{item.nodeId} · {[item.subfolder, item.filename].filter(Boolean).join("/")}</span>
                            </Button>
                        ))}
                    </div>
                    <Button onClick={() => finish(-1)}>暂不选择</Button>
                </div>
            ),
        });
    }), [modal]);
}
