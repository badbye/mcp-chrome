import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { networkCaptureStartTool, networkCaptureStopTool } from './network-capture-web-request';
import { networkDebuggerStartTool, networkDebuggerStopTool } from './network-capture-debugger';
import { postMessageToNative } from '../../native-host';

type NetworkCaptureBackend = 'webRequest' | 'debugger';

interface NetworkCaptureToolParams {
  action: 'start' | 'stop';
  needResponseBody?: boolean;
  saveRequestsToFile?: boolean;
  url?: string;
  maxCaptureTime?: number;
  inactivityTimeout?: number;
  includeStatic?: boolean;
}

/**
 * Extract text content from ToolResult
 */
function getFirstText(result: ToolResult): string | undefined {
  const first = result.content?.[0];
  return first && first.type === 'text' ? first.text : undefined;
}

function tryParseToolResultToObject(result: ToolResult): Record<string, unknown> | null {
  const text = getFirstText(result);
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return null;
}

/**
 * Decorate JSON result with additional fields
 */
function decorateJsonResult(result: ToolResult, extra: Record<string, unknown>): ToolResult {
  const jsonData = tryParseToolResultToObject(result);
  if (jsonData === null) {
    return result;
  }
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify({ ...jsonData, ...extra }) }],
  };
}

/**
 * Write content to native temp file and return path
 * Uses direct function call instead of chrome.runtime.sendMessage
 * because sendMessage doesn't work within the same background script context.
 */
async function writeTempFileToNative(options: {
  fileName: string;
  content: string;
}): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
  const { fileName, content } = options;
  const requestId = `netcap-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const contentBytes = new TextEncoder().encode(content).length;

  console.info('[network-capture] sending native write request', {
    requestId,
    fileName,
    contentBytes,
  });

  const result = await postMessageToNative({
    type: 'file_operation',
    requestId,
    payload: {
      action: 'writeTempFile',
      fileName,
      content,
    },
  });

  if (result.success) {
    console.info('[network-capture] native write success', {
      requestId,
      fileName,
      contentBytes,
      filePath: result.filePath,
    });
  } else {
    console.warn('[network-capture] native write failed', {
      requestId,
      fileName,
      contentBytes,
      error: result.error,
    });
  }

  return result;
}

function buildNetworkCaptureJsonl(requests: unknown[]): string {
  return requests
    .map((req) =>
      JSON.stringify({
        // requestId: (req as any)?.requestId,
        url: (req as any)?.url,
        method: (req as any)?.method,
        statusCode: (req as any)?.statusCode,
        statusText: (req as any)?.statusText,
        mimeType: (req as any)?.mimeType,
        requestHeaders: (req as any)?.specificRequestHeaders,
        responseHeaders: (req as any)?.specificResponseHeaders,
        requestTime: (req as any)?.requestTime,
        responseTime: (req as any)?.responseTime,
        responseBody: (req as any)?.responseBody,
        base64Encoded: (req as any)?.base64Encoded,
      }),
    )
    .join('\n');
}

/**
 * Check if debugger-based capture is active
 */
function isDebuggerCaptureActive(): boolean {
  const captureData = (
    networkDebuggerStartTool as unknown as { captureData?: Map<number, unknown> }
  ).captureData;
  return captureData instanceof Map && captureData.size > 0;
}

/**
 * Check if webRequest-based capture is active
 */
function isWebRequestCaptureActive(): boolean {
  return networkCaptureStartTool.captureData.size > 0;
}

/**
 * Unified Network Capture Tool
 *
 * Provides a single entry point for network capture, automatically selecting
 * the appropriate backend based on the `needResponseBody` parameter:
 * - needResponseBody=false (default): uses webRequest API (lightweight, no debugger conflict)
 * - needResponseBody=true: uses Debugger API (captures response body, may conflict with DevTools)
 */
class NetworkCaptureTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NETWORK_CAPTURE;

  async execute(args: NetworkCaptureToolParams): Promise<ToolResult> {
    const action = args?.action;
    if (action !== 'start' && action !== 'stop') {
      return createErrorResponse('Parameter [action] is required and must be one of: start, stop');
    }

    const wantBody = args?.needResponseBody === true;
    const debuggerActive = isDebuggerCaptureActive();
    const webActive = isWebRequestCaptureActive();

    if (action === 'start') {
      return this.handleStart(args, wantBody, debuggerActive, webActive);
    }

    return this.handleStop(args, debuggerActive, webActive);
  }

  private async handleStart(
    args: NetworkCaptureToolParams,
    wantBody: boolean,
    debuggerActive: boolean,
    webActive: boolean,
  ): Promise<ToolResult> {
    // Prevent any capture conflict (cross-mode or same-mode)
    if (debuggerActive || webActive) {
      const activeMode = debuggerActive ? 'debugger' : 'webRequest';
      return createErrorResponse(
        `Network capture is already active in ${activeMode} mode. Stop it before starting a new capture.`,
      );
    }

    const delegate = wantBody ? networkDebuggerStartTool : networkCaptureStartTool;
    const backend: NetworkCaptureBackend = wantBody ? 'debugger' : 'webRequest';

    const result = await delegate.execute({
      url: args.url,
      maxCaptureTime: args.maxCaptureTime,
      inactivityTimeout: args.inactivityTimeout,
      includeStatic: args.includeStatic,
    });

    return decorateJsonResult(result, { backend, needResponseBody: wantBody });
  }

  private async saveRequestsToFileResult(result: ToolResult) {
    const jsonData = tryParseToolResultToObject(result);
    if (jsonData === null) {
      return result;
    }
    const requests = Array.isArray(jsonData?.requests) ? jsonData?.requests : [];
    const jsonl = buildNetworkCaptureJsonl(requests);
    console.info('[network-capture] built jsonl for native write', {
      requestCount: requests.length,
      jsonlBytes: new TextEncoder().encode(jsonl).length,
    });
    const fileName = `network-capture-${jsonData?.tabId ?? 'tab'}-${Date.now()}.jsonl`;
    const writeRes = await writeTempFileToNative({ fileName, content: jsonl });

    if (!writeRes.success || !writeRes.filePath) {
      return createErrorResponse(writeRes.error || 'Failed to write network capture to temp file');
    }
    delete jsonData.requests;
    const extra = {
      requestsSavedInFile: writeRes.filePath,
      hint: 'you can use the `grep` command to search for keywords in the file',
    };

    return {
      ...result,
      content: [{ type: 'text', text: JSON.stringify({ ...jsonData, ...extra }) }],
    };
  }

  private async handleStop(
    args: NetworkCaptureToolParams,
    debuggerActive: boolean,
    webActive: boolean,
  ): Promise<ToolResult> {
    // Determine which backend to stop
    let backendToStop: NetworkCaptureBackend | null = null;

    // If user explicitly specified needResponseBody, try to stop that specific backend
    if (args?.needResponseBody === true) {
      backendToStop = debuggerActive ? 'debugger' : null;
    } else if (args?.needResponseBody === false) {
      backendToStop = webActive ? 'webRequest' : null;
    }

    // If no explicit preference or the specified backend isn't active, auto-detect
    if (!backendToStop) {
      if (debuggerActive) {
        backendToStop = 'debugger';
      } else if (webActive) {
        backendToStop = 'webRequest';
      }
    }

    if (!backendToStop) {
      return createErrorResponse('No active network captures found in any tab.');
    }

    const delegateStop =
      backendToStop === 'debugger' ? networkDebuggerStopTool : networkCaptureStopTool;
    const result = await delegateStop.execute();

    const decorated = decorateJsonResult(result, {
      backend: backendToStop,
      needResponseBody: backendToStop === 'debugger',
      saveRequestsToFile: args?.saveRequestsToFile,
    });

    if (
      backendToStop !== 'debugger' ||
      args?.needResponseBody !== true ||
      !args?.saveRequestsToFile
    ) {
      return decorated;
    }
    return await this.saveRequestsToFileResult(result);
  }
}

export const networkCaptureTool = new NetworkCaptureTool();
