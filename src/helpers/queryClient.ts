import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			refetchOnWindowFocus: false,
		},
	},
});

export async function refetchQuery(queryKey: string[]) {
	return queryClient.refetchQueries({ queryKey, exact: true });
}
