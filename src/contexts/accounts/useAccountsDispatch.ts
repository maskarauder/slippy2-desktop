import {
	type Account,
	type Accounts,
	deleteTokens,
	saveAccounts,
} from '@/helpers/json/accounts';
import { createContext, useCallback, useContext, useMemo } from 'react';
import { contextErrorMessage } from '../common';
import {
	replaceWidgetAccountSlots,
	type WidgetAccountSlots,
} from '@/helpers/widgetAccountMigration';

type AccountsAction =
	| { type: 'widget-update-slots'; slots: WidgetAccountSlots }
	| {
			type: 'update-profile';
			id: string;
			username: string;
			displayName: string;
			image: string;
	  }
	| {
			type: 'set-reauthorize';
			id: string;
			reauthorize: boolean;
	  }
	| {
			type: 'add';
			account: Account;
	  }
	| {
			type: 'set';
			accounts: Accounts;
	  }
	| {
			type: 'set-default';
			accountId: string;
			accountType: Account['type'];
			accountService: Account['service'];
	  }
	| {
			type: 'remove';
			id: string;
	  }
	| {
			type: 'slot';
			accountId: string;
			widgetId: string;
			slotIndex: number;
	  }
	| {
			type: 'copy-widget-accounts';
			sourceWidgetId: string;
			destinationWidgetId: string;
	  };

export const AccountsDispatchContext = createContext<
	React.Dispatch<AccountsAction> | undefined
>(undefined);

export function useAccountsDispatch() {
	const dispatch = useContext(AccountsDispatchContext);

	if (!dispatch) {
		throw new Error(
			contextErrorMessage('useAccountsDispatch', 'AccountsDispatchContext'),
		);
	}

	const addAccount = useCallback(
		(account: Account) => {
			dispatch({ type: 'add', account });
		},
		[dispatch],
	);

	const removeAccount = useCallback(
		(id: string) => {
			dispatch({ type: 'remove', id });
			void deleteTokens(id).catch(() => {});
		},
		[dispatch],
	);

	const setDefaultAccount = useCallback(
		(
			accountId: string,
			accountService: Account['service'],
			accountType: Account['type'],
		) => {
			dispatch({ type: 'set-default', accountId, accountService, accountType });
		},
		[dispatch],
	);

	const slotAccount = useCallback(
		(accountId: string, widgetId: string, slotIndex: number) => {
			dispatch({ type: 'slot', accountId, widgetId, slotIndex });
		},
		[dispatch],
	);

	const copyWidgetAccounts = useCallback(
		(sourceWidgetId: string, destinationWidgetId: string) => {
			dispatch({
				type: 'copy-widget-accounts',
				sourceWidgetId,
				destinationWidgetId,
			});
		},
		[dispatch],
	);

	return useMemo(
		() => ({
			addAccount,
			removeAccount,
			setDefaultAccount,
			slotAccount,
			copyWidgetAccounts,
		}),
		[
			addAccount,
			removeAccount,
			setDefaultAccount,
			slotAccount,
			copyWidgetAccounts,
		],
	);
}

export function accountsReducer(
	state: Accounts,
	action: AccountsAction,
): Accounts {
	const newState = structuredClone(state);

	switch (action.type) {
		case 'widget-update-slots': {
			// Native update already saved these assignments. Keep newer profile data.
			return replaceWidgetAccountSlots(state, action.slots);
		}
		case 'set': {
			return action.accounts;
		}
		case 'update-profile': {
			const existing = newState[action.id];
			if (!existing) return state;
			existing.username = action.username;
			existing.displayName = action.displayName;
			existing.image = action.image;
			break;
		}
		case 'set-reauthorize': {
			const existing = newState[action.id];
			if (!existing || existing.reauthorize === action.reauthorize)
				return state;
			existing.reauthorize = action.reauthorize;
			break;
		}
		case 'add': {
			// deep copy data
			const newAccount: Account = structuredClone(action.account);
			// Delayed profile/auth responses may carry pre-upgrade slot indices.
			if (state[newAccount.id])
				newAccount.widgets = structuredClone(
					state[newAccount.id]!.widgets,
				);

			// set/update new account value
			newState[newAccount.id] = newAccount;
			break;
		}
		case 'set-default': {
			const { accountId, accountService, accountType } = action;

			Object.values(newState).forEach(account => {
				if (account.id === accountId) {
					// set default account
					newState[account.id]!.default = true;
				} else if (
					accountService === account.service &&
					accountType === account.type
				) {
					// remove default from other related accounts
					newState[account.id]!.default = false;
				}
			});

			break;
		}
		case 'remove': {
			delete newState[action.id];
			break;
		}
		case 'slot': {
			const { slotIndex, accountId, widgetId } = action;

			Object.values(newState).forEach(account => {
				if (account.id === accountId) {
					// add account to slot
					newState[account.id]!.widgets[widgetId] = slotIndex;
				} else if (newState[account.id]!.widgets[widgetId] === slotIndex) {
					// remove other accounts from slot
					delete newState[account.id]!.widgets[widgetId];
				}
			});

			break;
		}
		case 'copy-widget-accounts': {
			const { sourceWidgetId, destinationWidgetId } = action;

			Object.values(newState).forEach(account => {
				const sourceSlotIndex: number | undefined =
					newState[account.id]!.widgets[sourceWidgetId];

				if (sourceSlotIndex !== undefined) {
					newState[account.id]!.widgets[destinationWidgetId] = sourceSlotIndex;
				}
			});
		}
	}

	saveAccounts(newState);
	return newState;
}
