import type { Account } from '@/helpers/json/accounts';
import MusicNotesSvg from '@@/svg/MusicNoteSvg';
import VideoCameraSvg from '@@/svg/VideoCameraSvg';
import YoutubeSvg from '@@/svg/YoutubeSvg';
import TwitchSvg from '../svg/TwitchSvg';
import Tag from './Tag';

type AccountServiceTagProps = {
	service: Account['service'];
	mini?: boolean;
};

export default function AccountServiceTag({
	service,
	mini,
}: AccountServiceTagProps) {
	switch (service) {
		case 'twitch':
			return (
				<Tag
					label='Twitch'
					icon={<TwitchSvg className='h-4' />}
					className='border-violet-700 bg-[#9146FF]'
					mini={mini}
				/>
			);
		case 'youtube':
			return (
				<Tag
					label='YouTube'
					icon={<YoutubeSvg className='h-4' />}
					className='border-rose-950 bg-rose-800'
					mini={mini}
				/>
			);
		case 'tiktok':
			return (
				<Tag
					label='TikTok LIVE'
					icon={<MusicNotesSvg className='h-4' />}
					className='border-cyan-400 bg-zinc-950 text-white'
					mini={mini}
				/>
			);
		case 'altstream':
			return (
				<Tag
					label='AltStream'
					icon={<VideoCameraSvg className='h-4' />}
					className='border-pink-700 bg-pink-600 text-white'
					mini={mini}
				/>
			);
		default:
			return null;
	}
}
