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
 * 用户组角标压在头像底部（半悬在圆外），不占额外高度。
 * 头像没加载出来时才显示用户名首字母 —— 有图还压一个字母在上面是纯干扰。
 */
export default function AvatarDock({ user, server, onOpenSettings }: Props) {
  const [failed, setFailed] = useState(false);
  const base = server.replace(/\/+$/, '');
  const avatar = !failed && base ? `${base}${user.avatar || `/api/avatar/${user.id}.jpg`}` : '';
  const role = ROLE_LABEL[user.role] ? user.role : 'user';

  return (
    <button type="button" className="avatar-dock" onClick={onOpenSettings} title="打开设置">
      <span className="avatar-wrap">
        <span className={`avatar role-${role}`}>
          {avatar ? (
            <img src={avatar} alt="" onError={() => setFailed(true)} />
          ) : (
            <em>{(user.username || '?').slice(0, 1).toUpperCase()}</em>
          )}
        </span>
        <span className={`role-tag is-${role}`}>{ROLE_LABEL[role]}</span>
      </span>
      <span className="dock-label">设置</span>
    </button>
  );
}
