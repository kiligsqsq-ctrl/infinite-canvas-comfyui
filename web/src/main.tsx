import React from "react";
import { createRoot } from "react-dom/client";
import "antd/dist/reset.css";
import "./styles/globals.css";
import { RouterProvider } from "react-router-dom";

import { AppErrorBoundary } from "@/components/layout/app-error-boundary";
import { AppProviders } from "@/components/layout/app-providers";
import "@/i18n";
import { initAnalytics } from "@/lib/analytics";
import { installDesktopNetworkBridge } from "@/lib/desktop-runtime";
import { router } from "@/router";
import { releaseIdleMedia } from "@/services/media-url-cache";
import { useAssetStore } from "@/stores/use-asset-store";

installDesktopNetworkBridge();
window.setInterval(() => {
    const { hydrated, assets } = useAssetStore.getState();
    if (hydrated) releaseIdleMedia(assets);
}, 30_000);
initAnalytics();

document.body.style.fontFamily = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';

createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
        <AppProviders>
            <AppErrorBoundary>
                <RouterProvider router={router} />
            </AppErrorBoundary>
        </AppProviders>
    </React.StrictMode>,
);
