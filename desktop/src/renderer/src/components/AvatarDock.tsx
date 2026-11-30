import { useState } from 'react';
import type { AccountUser } from '@shared/types';

interface Props {
  user: AccountUser;
  server: string;
  onOpenSettings: () => void;
}

/**
 * 左下角只有一个头像。导航收进顶栏之后，设置不需要再占一列位置，
 * 挂在这里既不妨碍看封面，又比藏在菜单里好找——悬停会浮出「设置」。
 */
export default function AvatarDock({ user, server, onOpenSettings }: Props) {
  const [broken, setBroken] = useState(false);
  const base = server.replace(/\/+$/, '');
  const avatar = !broken && base ? `${base}${user.avatar || `/api/avatar/${user.id}.jpg`}` : '';

  return (
    <button type="button" className="avatar-dock" onClick={onOpenSettings} title="设置">
      <span className="avatar">
        {avatar && <img src={avatar} alt="" onError={() => setBroken(true)} />}
        <em>{(user.username || '?').slice(0, 1).toUpperCase()}</em>
      </span>
      <span className="dock-label">设置</span>
    </button>
  );
}
