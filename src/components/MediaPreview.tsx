import { DEFAULT_VOLUME } from '@@/json/widgetValues';
import clsx from 'clsx';
import { useEffect, useRef } from 'react';

type MediaPreviewProps = {
	type: 'image' | 'video' | 'audio';
	src: string;
	volume?: number;
};

export default function MediaPreview({
	type,
	src,
	volume = DEFAULT_VOLUME,
	className: customClassName,
}: Props.WithClassName<MediaPreviewProps>) {
	const className = clsx('object-scale-down smooth-image', customClassName);
	const videoRef = useRef<HTMLVideoElement>(null);
	const audioRef = useRef<HTMLAudioElement>(null);

	useEffect(() => {
		const video = videoRef.current;
		const audio = audioRef.current;
		function updateVolume() {
			if (video) video.volume = volume;
			if (audio) audio.volume = volume;
		}

		updateVolume();
		video?.addEventListener('loadstart', updateVolume);
		audio?.addEventListener('loadstart', updateVolume);

		return () => {
			video?.removeEventListener('loadstart', updateVolume);
			audio?.removeEventListener('loadstart', updateVolume);
		};
	}, [volume, type, src]);

	switch (type) {
		case 'image':
			return <img className={className} src={src} />;
		case 'video':
			return <VideoPreview ref={videoRef} className={className} src={src} />;
		case 'audio':
			return <AudioPreview ref={audioRef} className={className} src={src} />;
		default:
			return null;
	}
}

type VideoPreviewProps = {
	ref?: React.Ref<HTMLVideoElement | null>;
	src: string;
};

function VideoPreview({
	ref,
	className,
	src,
}: Props.WithClassName<VideoPreviewProps>) {
	return (
		<video
			ref={ref}
			controls
			controlsList='nodownload noplaybackrate'
			disablePictureInPicture
			className={clsx(className, 'size-full')}
			src={src}
		/>
	);
}

type AudioPreviewProps = {
	ref?: React.Ref<HTMLAudioElement | null>;
	src: string;
};

function AudioPreview({
	ref,
	className,
	src,
}: Props.WithClassName<AudioPreviewProps>) {
	return (
		<audio
			ref={ref}
			controls
			controlsList='nodownload noplaybackrate'
			className={clsx(
				className,
				'w-full overflow-hidden rounded-full border border-white outline-2 outline-zinc-400 focus-visible:outline-4 focus-visible:outline-lime-600',
			)}
			src={src}
		/>
	);
}
