import { VideoExcerptEmbed } from '../../VideoExcerptEmbed';

interface VideoRendererProps {
  show?: string;
  videoSourceWikilink: string;
  lensSourcePath: string;
}

export function VideoRenderer(props: VideoRendererProps) {
  return <VideoExcerptEmbed {...props} />;
}
