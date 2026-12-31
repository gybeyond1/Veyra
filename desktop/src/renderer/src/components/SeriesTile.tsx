import type { SeriesCard } from '@shared/types';
import Cover from './Cover';
import { rememberCover } from '../titleCover';

interface Props {
  item: SeriesCard;
  onOpen: (id: string, fallback: { title: string; cover: string; description?: string; episodeLabel?: string; seasonIndex?: number; albumId?: string; schedulePublishTime?: number; subInfo?: string; subscribeNum?: number }) => void;
}

export default function SeriesTile({ item, onOpen }: Props) {
  return (
    <button
      type="button"
      className="tile"
      onClick={() => {
        // 列表卡片封面是另一条链取来的好封面，先记下：详情/历史/收藏的坏 URL 都靠它兜底
        rememberCover(item.title, item.cover, item.id);
        onOpen(item.id, {
          title: item.title,
          cover: item.cover,
          description: item.description,
          episodeLabel: item.episodeLabel || (item.episodeCount ? `全 ${item.episodeCount} 集` : ''),
          seasonIndex: item.seasonIndex,
          albumId: item.albumId,
          schedulePublishTime: item.schedulePublishTime,
          subInfo: item.subInfo,
          subscribeNum: item.subscribeNum,
        });
      }}
      title={item.title}
    >
      <div className="tile-art">
        <Cover src={item.cover} alt={item.title} />
        {item.badge && <span className="tile-badge">{item.badge}</span>}
        <span className="tile-play">
          <svg viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5.5v13l11-6.5z" />
          </svg>
        </span>
      </div>
      <p className="tile-title">{item.title}</p>
    </button>
  );
}
