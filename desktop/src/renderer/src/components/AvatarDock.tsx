import { useState } from 'react';
import type { AccountUser } from '@shared/types';

interface Props {
  user: AccountUser;
  server: string;
  onOpenSettings: () => void;
}

/** 服务端只有三种角色，界面上照用户的说法叫「管理员 / 特权组 / 普通用户」 */
const ROLE_LABEL: Record<string, string> = { admin: '管理员', vip: '特权组', user: '普通用户' };

/**
 * 左下角只有一颗头像，点开是设置。
 * 头像下面是用户组角标，一眼能看出当前账号是什么身份。
 */
export default function AvatarDock({ user, server, onOpenSettings }: Props) {
  const [broken, setBroken] = useState(false);
  const base = server.replace(/\/+$/, '');
  const avatar = !broken && base ? `${base}${user.avatar || `/api/avatar/${user.id}.jpg`}` : '';
  const role = ROLE_LABEL[user.role] ? user.role : 'user';

  return (
    <button type="button" className="avatar-dock" onClick={onOpenSettings} title="打开设置">
      <span className={`avatar role-${role}`}>
        {avatar && <img src={avatar} alt="" onError={() => setBroken(true)} />}
        <em>{(user.username || '?').slice(0, 1).toUpperCase()}</em>
      </span>
      <span className={`role-tag is-${role}`}>{ROLE_LABEL[role]}</span>
      <span className="dock-label">设置</span>
    </button>
  );
}
