// Rounding-to-zero theft in the tokenless market (agent-tokenless.oscript); the token version is in rounding-attack.test.oscript.js.
// Before the fix, floor() in buy and add_liquidity could issue 0 tokens while the whole payment stayed in the reserve.
// The attacker drained supply to 1 token per outcome, then pumped the reserve with add_liquidity calls that issued 0,
// so that victims' buys and liquidity additions also issued 0 and their money ended up with the attacker.
// Now:
// - a buy by type and a liquidity addition must issue at least min_issued_amount tokens, otherwise the payment is returned;
// - a trade by explicit amounts must leave the supply of each outcome either 0 or at least min_issued_amount,
//   so the supply cannot be drained to dust and the price of 1 token stays proportional to the reserve.
const { expect } = require('chai');
const path = require('path');
const moment = require('moment');

const variant = { name: 'tokenless', agent: '../agent-tokenless.oscript', is_tokenless: true };

const min_issued_amount = 1000;
const network_fee = 1e4;

describe(`Rounding attack (${variant.name}): minimum issued amount and minimum remaining supply`, function () {
	this.timeout(600000);

	before(async () => {
		this.network = await Network.create()
			.with.agent({ aaLib: path.join(__dirname, '../aa-lib.oscript') })
			.with.agent({ predictionBaseAgent: path.join(__dirname, variant.agent) })
			.with.agent({ predictionFactoryAgent: path.join(__dirname, '../factory.oscript') })
			.with.wallet({ attacker: { base: 100e9 } })
			.with.wallet({ victim: { base: 50e9 } })
			.with.wallet({ oracle: 1e9 })
			.run();
		this.attacker = this.network.wallet.attacker;
		this.victim = this.network.wallet.victim;
		this.oracleAddress = await this.network.wallet.oracle.getAddress();
		this.now = Math.floor(Date.now() / 1000);
	});

	const resp = async (wallet, unit) => {
		const { response } = await this.network.getAaResponseToUnitOnNode(wallet, unit);
		if (response.response_unit) await this.network.witnessUntilStable(response.response_unit);
		return response;
	};

	const sendData = async (wallet, aa, amount, data) => {
		const { unit, error } = await wallet.sendMulti({ base_outputs: [{ address: aa, amount }], messages: [{ app: 'data', payload: data }] });
		expect(error).to.be.null;
		return resp(wallet, unit);
	};

	const sendTokens = async (wallet, outputs_by_asset) => {
		const { unit, error } = await wallet.sendMulti({ outputs_by_asset });
		expect(error).to.be.null;
		return resp(wallet, unit);
	};

	const paymentsTo = async (wallet, r) => {
		if (!r.response_unit) return [];
		const address = await wallet.getAddress();
		const { unitObj } = await wallet.getUnitInfo({ unit: r.response_unit });
		return Utils.getExternalPayments(unitObj).filter(p => p.address === address);
	};

	const readVars = async () => (await this.attacker.readAAStateVars(this.aa)).vars;

	// redeem the attacker's YES and NO tokens so that `left` tokens of each outcome remain in circulation
	const redeemDownTo = async (left) => {
		const { supplies } = await readVars();
		return variant.is_tokenless
			? sendData(this.attacker, this.aa, network_fee, { yes_amount: -(supplies.yes - left), no_amount: -(supplies.no - left) })
			: sendTokens(this.attacker, {
				base: [{ address: this.aa, amount: network_fee }],
				[this.yes]: [{ address: this.aa, amount: supplies.yes - left }],
				[this.no]: [{ address: this.aa, amount: supplies.no - left }],
			});
	};

	it('Create a market', async () => {
		const { unit, error } = await this.attacker.triggerAaWithData({
			toAddress: this.network.agent.predictionFactoryAgent,
			amount: 20000,
			data: {
				oracle: this.oracleAddress,
				comparison: '==',
				feed_name: 'ATK',
				datafeed_value: 'YES',
				event_date: moment.unix(this.now + 30 * 86400).utc().format('YYYY-MM-DDTHH:mm:ss'),
				waiting_period_length: 86400,
				reserve_asset: 'base',
				is_tokenless: variant.is_tokenless,
			},
		});
		expect(error).to.be.null;
		const r = await resp(this.attacker, unit);
		expect(r.bounced).to.be.false;
		this.aa = r.response.responseVars.prediction_address;
		const vars = await readVars();
		this.yes = vars.yes_asset;
		this.no = vars.no_asset;
	});

	it('Initial liquidity that would issue too few tokens is bounced', async () => {
		const r = await sendData(this.attacker, this.aa, network_fee + 500, { add_liquidity: 1, yes_amount_ratio: 0.5 });
		expect(r.bounced).to.be.true;
		expect(r.response.error.message).to.include('the supply of each outcome must be 0 or at least ' + min_issued_amount); // 353 tokens of each outcome
	});

	it('Attacker adds initial liquidity', async () => {
		const r = await sendData(this.attacker, this.aa, 1e8 + network_fee, { add_liquidity: 1, yes_amount_ratio: 0.5 });
		expect(r.bounced).to.be.false;
	});

	it('Redeeming down to 1 token per outcome is bounced', async () => {
		const r = await redeemDownTo(1);
		expect(r.bounced).to.be.true;
		expect(r.response.error.message).to.include('the supply of each outcome must be 0 or at least ' + min_issued_amount);
	});

	it('Redeeming down to the minimum supply is allowed', async () => {
		const r = await redeemDownTo(min_issued_amount);
		expect(r.bounced).to.be.false;

		const vars = await readVars();
		expect(vars.supplies).to.deep.eq({ yes: min_issued_amount, no: min_issued_amount, draw: 0 });
	});

	it('Pumping the reserve with add_liquidity just under the reserve is bounced', async () => {
		const { reserve } = await readVars();
		const r = await sendData(this.attacker, this.aa, reserve - 1 + network_fee, { add_liquidity: 1 });
		expect(r.bounced).to.be.true;
		expect(r.response.error.message).to.include('too few tokens issued: 999');

		const vars = await readVars();
		expect(vars.reserve).to.eq(reserve);
	});

	it('Pumping by adding a lot of liquidity and redeeming back to the minimum leaves the redeem fee in the reserve', async () => {
		const { reserve } = await readVars();
		let r = await sendData(this.attacker, this.aa, reserve * (min_issued_amount + 1) + network_fee, { add_liquidity: 1 });
		expect(r.bounced).to.be.false;
		r = await redeemDownTo(min_issued_amount);
		expect(r.bounced).to.be.false;

		const vars = await readVars();
		expect(vars.supplies).to.deep.eq({ yes: min_issued_amount, no: min_issued_amount, draw: 0 });
		this.pumpedReserve = vars.reserve;
	});

	it('Buy by type that would issue too few tokens is refunded', async () => {
		const r = await sendData(this.victim, this.aa, 1000 + network_fee, { type: 'yes' });
		expect(r.bounced).to.be.false;
		expect(r.response.responseVars.error).to.include('too few tokens issued');

		const payments = await paymentsTo(this.victim, r);
		expect(payments.map(p => p.amount)).to.deep.eq([1000]);

		const vars = await readVars();
		expect(vars.reserve).to.eq(this.pumpedReserve);
	});

	it('Victim buying YES for 0.5 GB gets tokens worth the payment', async () => {
		const r = await sendData(this.victim, this.aa, 5e8 + network_fee, { type: 'yes' });
		expect(r.bounced).to.be.false;
		expect(r.response.responseVars.error).to.be.undefined;
		const yes_amount = r.response.responseVars.yes_amount;
		expect(yes_amount).to.be.gte(min_issued_amount);

		// if YES wins, the victim gets their share of the whole reserve, which must be no less than the payment minus the issue fee
		const vars = await readVars();
		const payout_if_yes = yes_amount / vars.supplies.yes * vars.reserve;
		expect(payout_if_yes).to.be.gte(5e8 * 0.99);
	});

	it('Victim adding 1.5 GB of liquidity gets tokens', async () => {
		const r = await sendData(this.victim, this.aa, 1.5e9 + network_fee, { add_liquidity: 1 });
		expect(r.bounced).to.be.false;
		expect(r.response.responseVars.yes_amount).to.be.gte(min_issued_amount);
		expect(r.response.responseVars.no_amount).to.be.gte(min_issued_amount);
	});

	after(async () => {
		await this.network.stop();
	});
});
