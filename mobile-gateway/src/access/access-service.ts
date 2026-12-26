import { fail, type AuthenticatedDeviceContext, type Scope, type Device } from '../../protocol/src/index.ts';
import { allowsWorkspace } from './workspace-grant.ts';
import type { DeviceService } from '../devices/device-service.ts';
export class AccessService {
    private readonly devices: DeviceService;
    constructor(devices: DeviceService) {
        this.devices = devices;
    }
    current(ctx: AuthenticatedDeviceContext): Device {
        return this.devices.current(ctx);
    }
    require(ctx: AuthenticatedDeviceContext, scope: Scope, workspaceId: string): void {
        const device = this.current(ctx);
        // 工作区范围由设备授权语义决定：`all` 按注册表现算（含以后新建的），
        // `selected` 才比对固化快照。规则只在 workspace-grant 里实现一次。
        if (!device.scopes.includes(scope) || !allowsWorkspace(device, workspaceId)) fail('FORBIDDEN');
    }
}
